import assert from 'node:assert/strict';
import {openPeople,responseFor,noOverflow} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';

const directory='/api/crm/directory';
const profilePath=party=>'/api/crm/parties/'+party.partyId+'/profile';
const label=(panel,name)=>panel.getByLabel(name,{exact:true});
const form=(page,name)=>page.getByRole('form',{name,exact:true});
async function result(pending,expected=200){
 const response=await pending;
 assert.equal(response.status(),expected,new URL(response.url()).pathname);
 return response.json();
}

async function exercise(page,viewer,account,mobile){
 await openPeople(page,mobile);
 const other=await createParty(page,'organization','Bright Horizons');
 const person=await createParty(page,'person','Casey Winters');
 const profile=page.getByRole('region',{name:'Relationship profile',exact:true});
 const fieldEditor=form(page,'Create custom field'),details=form(page,'Profile details');
 await fieldEditor.waitFor();
 assert.equal(await profile.count(),1,'Changing the selected party must unmount the previous profile');
 const key='Service hours';
 await label(fieldEditor,'Field label').fill(key);
 await fieldEditor.getByRole('combobox',{name:'Field type',exact:true}).selectOption('number');
 const creating=responseFor(page,'/api/crm/fields','POST');
 await button(fieldEditor,'Create field').click();
 const {field}=await result(creating,201);
 assert.equal(field.fieldType,'number');assert.equal(field.label,key);
 await label(details,key).fill('24');
 await label(details,'Tags').fill('Mentor');
 await label(details,'Lists').fill('Outreach');
 const updating=responseFor(page,profilePath(person),'PUT');
 await button(details,'Save profile').press('Enter');
 const {profile:saved}=await result(updating);
 assert.deepEqual(saved.fieldValues,{[field.fieldId]:24});
 assert.deepEqual(saved.tags,['Mentor']);assert.deepEqual(saved.lists,['Outreach']);
 await profile.getByRole('status').filter({hasText:'Profile saved.'}).waitFor();
 await checkPanel(page,profile);
 await page.reload();
 const choose=async(p,row)=>{
  await p.locator('.party-list').getByRole('button').filter({hasText:row.displayName}).click();
  await p.getByRole('heading',{name:row.displayName,exact:true}).waitFor();
 };
 await choose(page,person);
 assert.equal(await label(details,key).inputValue(),'24');
 assert.equal(await label(details,'Tags').inputValue(),'Mentor');
 assert.equal(await label(details,'Lists').inputValue(),'Outreach');

 const matches=page.getByRole('list',{name:'Matching relationships',exact:true});
 const filter=form(page,'Directory filters');
 async function search(action){
  const pending=responseFor(page,directory,'GET');
  await button(page,action).click();
  return (await result(pending)).parties;
 }
 await navigate(page,mobile,'Lists & views');
 await matches.getByText(other.displayName,{exact:true}).first().waitFor();
 await label(filter,'Tag').fill('Mentor');
 assert.deepEqual((await search('Apply filters')).map(row=>row.partyId),[person.partyId]);
 await label(filter,'Tag').fill('');
 await label(filter,'List').fill('Outreach');
 assert.deepEqual((await search('Apply filters')).map(row=>row.partyId),[person.partyId]);
 const title='People for outreach';
 await label(form(page,'Save private view'),'View name').fill(title);
 const viewPending=responseFor(page,directory+'/views','POST');
 await button(page,'Save view').press('Enter');
 const {view}=await result(viewPending,201);
 assert.equal(view.name,title);assert.equal(view.filters.list,'Outreach');
 await page.reload();
 await matches.getByText(other.displayName,{exact:true}).first().waitFor();
 assert.deepEqual((await search('Open '+title)).map(row=>row.partyId),[person.partyId]);
 assert.equal(await label(filter,'List').inputValue(),'Outreach');
 const unfiltered=await search('Clear filters');
 assert.equal(unfiltered.length,2);
 for(const party of [person,other])await label(matches,'Select '+party.displayName).check();
 const bulk=form(page,'Bulk changes');
 await bulk.getByRole('combobox',{name:'Action',exact:true}).selectOption('add');await bulk.getByRole('combobox',{name:'Field',exact:true}).selectOption('tags');
 await label(bulk,'Tag or list name').fill('Follow-up');
 const previewing=responseFor(page,directory+'/bulk/preview','POST');
 await button(bulk,'Preview changes').press('Enter');
 const {preview}=await result(previewing);
 assert.equal(preview.selectedCount,2);assert.equal(preview.changedCount,2);
 const current=()=>page.evaluate(async url=>(await (await fetch(url)).json()).parties,directory);
 assert.deepEqual(await current(),unfiltered,'Preview cannot edit either record');
 await page.getByRole('heading',{name:'Review changes',exact:true}).waitFor();
 await checkPanel(page,filter);
 await noOverflow(page);
 const confirming=responseFor(page,directory+'/bulk/confirm','POST');
 await button(page,'Confirm changes').click();
 const change=await result(confirming);
 assert.equal(change.changedCount,2);
 await page.getByRole('status').filter({hasText:'Changes saved.'}).waitFor();
 const persisted=await current();
 assert.equal(persisted.length,2);
 for(const row of persisted)assert.ok(row.tags.includes('Follow-up'));
 const updated=persisted.find(row=>row.partyId===person.partyId);
 assert.ok(updated.tags.includes('Mentor'));assert.deepEqual(updated.lists,['Outreach']);
 const original=await page.evaluate(async url=>(await (await fetch(url)).json()).profile,profilePath(person));
 assert.deepEqual(original.fieldValues,saved.fieldValues);

 // The viewer signed in before the owner created any records. Refresh that
 // independent session so that its initial directory is read after the commit.
 await viewer.reload();await openPeople(viewer,mobile);await choose(viewer,person);
 const readOnly=viewer.getByRole('region',{name:'Relationship profile',exact:true});
 await readOnly.getByText('This profile is read-only.',{exact:true}).waitFor();
 await readOnly.getByText('24',{exact:true}).waitFor();
 for(const name of ['Save profile','Create field'])assert.equal(await button(viewer,name).count(),0);
 const privateRead=responseFor(viewer,directory+'/views','GET');
 await navigate(viewer,mobile,'Lists & views');
 assert.deepEqual((await result(privateRead)).views,[]);
 await viewer.getByRole('list',{name:'Matching relationships',exact:true}).waitFor();
 assert.equal(await button(viewer,'Open '+title).count(),0);
 assert.equal(await form(viewer,'Bulk changes').count(),0);
 assert.equal(await viewer.getByRole('checkbox',{name:'Select '+person.displayName,exact:true}).count(),0);
 await noOverflow(viewer);
 return {typedField:true,profileReload:true,tagFilter:true,listFilter:true,viewReload:true,bulkPreview:true,bulkCommit:true,viewerReadOnly:true,noOverflow:true,changedParties:change.changedCount,axeChecks:2};
}
export const runCoreCustomization=options=>runWorkspace(options,exercise);
