import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {logout,noOverflow,responseFor} from './core-journey.mjs';
import {enrollAndRecover} from './core-access-workflows.mjs';
import {button,navigate,checkPanel,runWorkspace} from './core-workspace-browser.mjs';

const path='/api/auth/invitations';
const region=owner=>owner.getByRole('region',{name:'Workspace invitations',exact:true});
async function issue(owner,email,recipientInbox){
 const pane=region(owner);
 const draft=pane.getByRole('form',{name:'Invite a member',exact:true});
 await draft.getByLabel('Email address',{exact:true}).fill(email);
 await draft.getByRole('combobox',{name:'Invitation role',exact:true}).selectOption('staff');
 await button(draft,'Review invitation').press('Enter');
 const pending=responseFor(owner,path,'POST');
 await button(pane,'Send invitation').click();
 const response=await pending;
 assert.equal(response.status(),201);
 const messages=recipientInbox.get(email);
 assert.ok(messages?.length===1,'Exactly one delivery to the intended synthetic recipient');
 const token=messages[0];
 assert.ok(typeof token==='string'&&token.length>32);
 const text=await response.text();
 assert.ok(!text.includes(token),'No recipient secret may be returned to the issuer');
 const {invitation}=JSON.parse(text);
 await pane.getByRole('status').filter({hasText:'Invitation created.'}).waitFor();
 assert.ok(!(await owner.locator('body').innerText()).includes(token));
 await noOverflow(owner);
 return {token,invitation};
}

async function accept(recipient,{email,token,password},existing=false){
 if(!existing){
 const origin=new URL(recipient.url()).origin;
 await recipient.goto(origin);
 await button(recipient,'Accept invitation').click();
 }
 const form=recipient.getByRole('form',{name:'Accept invitation',exact:true});
 const fill=(name,value)=>form.getByLabel(name,{exact:true}).fill(value);
 await fill('Invitation email',email);
 if(!existing)await fill('Full name','Jordan Avery');
 await fill(existing?'Current password':'New password',password);
 await fill('Invitation code',token);
 await noOverflow(recipient);
 const joining=responseFor(recipient,path+'/accept','POST');
 await button(form,'Join workspace').press('Enter');
 const outcome=await joining;
 assert.ok(!recipient.url().includes(token));
 assert.ok(!(await outcome.text()).includes(token));
 return outcome;
}

export async function runCoreInvitations(options){
 // Use a separate production harness per viewport. The sign-in and MFA limits remain active.
 const journeys=[];
 for(const viewport of ['desktop','mobile']){
  const result=await runViewport(options,viewport);
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
 }
 return {journeys,cleanup:true};
}

function runViewport(options,viewport){
 // This is an isolated, in-memory test inbox. It has no HTTP route and no logging.
 const mailbox=new Map();
 const deliverInvitation=async({email,token})=>{
  assert.ok(email.endsWith('@example.test'));
  mailbox.set(email,[...(mailbox.get(email)||[]),token]);
 };
 return runWorkspace(options,async(owner,recipient,account,mobile,source)=>{
  const stamp=randomUUID(),revokedEmail='old-'+stamp+'@example.test',email='new-'+stamp+'@example.test';
  const password=' A9!'+randomUUID()+' ';
  await navigate(owner,mobile,'Workspace settings');
  const existing=await issue(owner,source.viewer.email,mailbox);
  await navigate(recipient,mobile,'Accept invitation');
  const joined=await accept(recipient,{...source.viewer,token:existing.token},true);
  assert.equal(joined.status(),200);
  await recipient.getByText('Invitation accepted. Choose the new workspace to switch.',{exact:true}).waitFor();
  const get=url=>recipient.evaluate(async url=>(await fetch(url)).json(),url);
  const current=await get('/api/auth/me');
  assert.equal(current.identity.identityId,source.viewer.identityId);
  assert.equal(current.membership.tenantId,source.tenantId);
  assert.equal(current.membership.role,'viewer');
  const {memberships}=await get('/api/auth/tenants');
  assert.equal(memberships.length,2);
  assert.equal(memberships.find(m=>m.tenantId===account.tenantId)?.role,'staff');
  await logout(recipient,mobile);
  const pane=region(owner);
  const initial=await issue(owner,revokedEmail,mailbox);
  const entry=pane.getByRole('listitem').filter({hasText:revokedEmail});
  await button(entry,'Revoke invitation').click();
  const revoking=responseFor(owner,path+'/'+initial.invitation.invitationId+'/revoke','POST');
  await button(pane,'Confirm revocation').click();
  assert.equal((await revoking).status(),200);
  await pane.getByRole('status').filter({hasText:'Invitation revoked.'}).waitFor();
  const old=await accept(recipient,{email:revokedEmail,token:initial.token,password});
  assert.ok([400,401,403,404,409,410,422].includes(old.status()),'Revoked code must be unusable');
  const {token}=await issue(owner,email,mailbox);
  assert.equal(mailbox.get(email).length+mailbox.get(revokedEmail).length,2);
  await checkPanel(owner,pane);
  const accepted=await accept(recipient,{email,token,password});
  assert.equal(accepted.status(),200);
  assert.equal((await accepted.json()).mfaEnrollmentRequired,true);
  await recipient.getByRole('heading',{name:'Set up multi-factor authentication'}).waitFor();
  assert.equal(await recipient.evaluate(async()=>(await fetch('/api/crm/parties')).status),401);
  const enrollment=await enrollAndRecover(recipient,null,{email,password,tenantId:account.tenantId,role:'staff'},mobile,{fromInvitation:true});
  assert.equal(enrollment.recoveryLogin,true);
  const replayed=await accept(recipient,{email,token,password});
  assert.ok([400,401,403,404,409,410,422].includes(replayed.status()),'The original invitation must be single-use');
  return {messages:3,existingMembership:true,inviterCannotReadCode:true,revocation:true,accepted:true,mfaRequired:true,memberLogin:true,singleUse:true,noOverflow:true};
 },{deliverInvitation,crossTenantViewer:true,viewports:[viewport]});
}
