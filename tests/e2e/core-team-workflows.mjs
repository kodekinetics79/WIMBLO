import assert from 'node:assert/strict';
import {login,logout,openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';

const path='/api/auth/teams';
const field=(form,name)=>form.getByLabel(name,{exact:true});
const named=(page,name)=>page.getByRole('form',{name,exact:true});
async function exercise(owner,staff,account,mobile){
 const origin=new URL(staff.url()).origin;
 await logout(staff,mobile);
 await openPeople(owner,mobile);
 const record=await createParty(owner,'person','Riley Morgan');
 await navigate(owner,mobile,'Workspace settings');
 const pane=owner.getByRole('region',{name:'Teams & manager access',exact:true});
 const roster=named(pane,'Team roster');
 await field(roster,'Team name').fill('Outreach');
 await field(roster,'Include Browser staff').check();
 await button(pane,'Review team').press('Enter');
 const creating=responseFor(owner,path,'POST');
 await button(pane,'Save team').click();
 const created=await creating;
 assert.equal(created.status(),201);
 const {team}=await created.json();
 assert.deepEqual(team.identityIds,[account.staff.identityId]);
 await button(pane,'Edit Outreach').waitFor();
 await owner.reload();
 await button(pane,'Edit Outreach').waitFor();
 async function setProfile(profile,roleId=null){
  const form=named(pane,'Manager access');
  await form.getByRole('combobox',{name:'Staff member',exact:true}).selectOption(account.staff.identityId);
  const preset=form.getByRole('combobox',{name:'Manager role',exact:true});
  await preset.selectOption(roleId??'');
  if(!roleId)await form.getByRole('combobox',{name:'Access profile',exact:true}).selectOption(profile);
  if(!roleId&&profile==='manager'){
   for(const name of ['Allow CSV exports','Allow bulk tag and list changes'])assert.equal(await field(form,name).isChecked(),false);
   await field(form,'Manager title').fill('Regional operations');
   await field(form,mobile?'Allow bulk tag and list changes':'Allow CSV exports').check();
  }
  await button(pane,'Review access').click();
  const pending=responseFor(owner,path+'/access/'+account.staff.identityId,'POST');
  await button(pane,'Save access').click();
  const res=await pending;
  assert.equal(res.status(),200);
  const {member}=await res.json();
  assert.equal(member.coreRoleId??null,roleId);
  assert.equal(member.coreProfile,profile);
  assert.equal(member.coreExport,profile==='manager'&&!mobile);
  assert.equal(member.coreBulk,profile==='manager'&&mobile);
  await pane.getByRole('status').filter({hasText:'Access saved.'}).waitFor();
 }
 await setProfile('manager');
 await checkPanel(owner,pane,{alignStart:true});
 await login(staff,origin,account.staff,'staff');
 const me=()=>staff.evaluate(async()=>{const res=await fetch('/api/auth/me');return {status:res.status,membership:(await res.json()).membership};});
 const current=await me();
 assert.equal(current.membership.coreProfile,'manager');
 assert.equal(current.membership.coreExport,!mobile);
 assert.equal(current.membership.coreBulk,mobile);
 await navigate(staff,mobile,'Lists & views');
 const matches=staff.getByRole('list',{name:'Matching relationships',exact:true});
 await matches.getByText(record.displayName,{exact:true}).first().waitFor();
 const select=field(matches,'Select '+record.displayName);
 if(mobile){
  await select.check();
  const bulk=named(staff,'Bulk changes');
  await bulk.getByRole('combobox',{name:'Action',exact:true}).selectOption('add');
  await bulk.getByRole('combobox',{name:'Field',exact:true}).selectOption('tags');
  await field(bulk,'Tag or list name').fill('Volunteer');
  const reviewing=responseFor(staff,'/api/crm/directory/bulk/preview','POST');
  await button(bulk,'Preview changes').click();
  assert.equal((await reviewing).status(),200);
  const committing=responseFor(staff,'/api/crm/directory/bulk/confirm','POST');
  await button(staff,'Confirm changes').click();
  const save=await committing;
  assert.equal(save.status(),200);
  assert.equal((await save.json()).changedCount,1);
 }else assert.equal(await select.count(),0);
 await noOverflow(staff);
 await navigate(staff,mobile,'Reports & data');
 await staff.getByRole('heading',{name:'Reports & data exchange',exact:true}).waitFor();
 const csv=button(staff,'Export complete CSV');
 await csv.waitFor();
 assert.equal(await csv.isEnabled(),!mobile);
 assert.equal(await button(staff,'Preview file').isEnabled(),false);
 if(!mobile){
  const exporting=responseFor(staff,'/api/crm/exports','POST');
  const downloading=staff.waitForEvent('download');
  downloading.catch(()=>{});
  await csv.click();
  const res=await exporting;
  assert.equal(res.status(),200);
  assert.equal(res.request().postDataJSON().definition.dataset,'parties');
  assert.ok((await res.text()).includes(record.displayName));
  assert.equal(await (await downloading).failure(),null);
 }
 await noOverflow(staff);
 await setProfile('member');
 assert.equal((await me()).status,401);
 const editor=named(pane,'Manager role');
 const name='Outreach lead';
 await field(editor,'Role name').fill(name);
 await field(editor,mobile?'Allow bulk tag and list changes':'Allow CSV exports').check();
 async function saveRole(id){
  await button(pane,'Review role').click();
  const pending=responseFor(owner,path+'/roles'+(id?'/'+id:''),'POST');
  await button(pane,'Save role').click();
  const res=await pending;
  assert.equal(res.status(),id?200:201);
  const {role}=await res.json();
  assert.equal(role.archived,Boolean(id));
  assert.equal(role.coreExport,!mobile);
  assert.equal(role.coreBulk,mobile);
  await pane.getByRole('status').filter({hasText:'Manager role saved.'}).waitFor();
  return role;
 }
 const role=await saveRole();
 assert.ok(role.roleId);
 await setProfile('manager',role.roleId);
 await owner.reload();
 const edit=button(pane,'Edit role '+name);
 await edit.waitFor();
 assert.equal(await edit.isDisabled(),true);
 const saved=await owner.evaluate(async path=>(await (await fetch(path)).json()),path);
 assert.equal(saved.roles.find(r=>r.roleId===role.roleId).assignedCount,1);
 const assigned=saved.members.find(m=>m.identityId===account.staff.identityId);
 assert.equal(assigned.coreRoleId,role.roleId);
 assert.equal(assigned.coreTitle,name);
 await checkPanel(owner,pane,{alignStart:true});
 await setProfile('member');
 await edit.click();
 await field(editor,'Archive role').check();
 const archived=await saveRole(role.roleId);
 assert.equal(archived.version,role.version+1);
 await noOverflow(owner);
 return {roster:true,namedRole:true,grant:mobile?'bulk':'export',separateGrants:true,revocation:true,noOverflow:true};
}

export async function runCoreTeams(options){
 const journeys=[];
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeStaff:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
 }
 return {journeys,cleanup:true};
}
