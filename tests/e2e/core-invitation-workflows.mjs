import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {logout,noOverflow,responseFor} from './core-journey.mjs';
import {enrollAndRecover} from './core-access-workflows.mjs';
import {button,navigate,checkPanel,runWorkspace} from './core-workspace-browser.mjs';

const path='/api/auth/invitations';
const region=owner=>owner.getByRole('region',{name:'Workspace invitations',exact:true});
const codeOf=link=>new URLSearchParams(new URL(link).hash.slice(1)).get('invitation');

// The owner creates the link on screen and reads it there; nothing delivers it for them.
async function issue(owner,email){
 const pane=region(owner);
 const draft=pane.getByRole('form',{name:'Invite a member',exact:true});
 await draft.getByLabel('Email address',{exact:true}).fill(email);
 await draft.getByRole('combobox',{name:'Invitation role',exact:true}).selectOption('staff');
 await button(draft,'Review invitation').press('Enter');
 const pending=responseFor(owner,path,'POST');
 await button(pane,'Create link').click();
 const response=await pending;
 assert.equal(response.status(),201);
 assert.equal(response.headers()['cache-control'],'no-store');
 const {invitation,link}=await response.json();
 const field=pane.getByLabel('Invitation link',{exact:true});
 await field.waitFor();
 assert.equal(await field.inputValue(),link);
 assert.equal(new URL(link).origin,new URL(owner.url()).origin);
 const token=codeOf(link);
 assert.ok(token&&token.length>32);
 await pane.getByText('Anyone who has this link can use it',{exact:false}).waitFor();
 // Aligned below the sticky top bar, so axe can read every background in the panel.
 await checkPanel(owner,pane.getByRole('group',{name:'Invitation link for '+email,exact:true}),{alignStart:true});
 await noOverflow(owner);
 await button(pane,'Close link').press('Enter');
 await field.waitFor({state:'detached'});
 assert.ok(!(await owner.content()).includes(token),'A closed link is gone from the page');
 await assertNotStored(owner,token);
 return {token,link,invitation};
}

async function assertNotStored(page,token){
 const stored=await page.evaluate(()=>JSON.stringify([{...localStorage},{...sessionStorage},document.cookie,location.href]));
 assert.ok(!stored.includes(token),'The code must not reach browser storage or the address bar');
}

// Opening the link is the only way the recipient gets the code: there is nothing to type it into.
async function accept(recipient,{email,link,password},existing=false){
 const token=codeOf(link);
 await recipient.goto('about:blank');
 const requested=[];
 const watch=request=>requested.push(request.url()+' '+(request.headers().referer||''));
 recipient.on('request',watch);
 await recipient.goto(link);
 const form=recipient.getByRole('form',{name:'Accept invitation',exact:true});
 const fill=(name,value)=>form.getByLabel(name,{exact:true}).fill(value);
 await fill('Invitation email',email);
 assert.equal(await recipient.evaluate(()=>location.hash),'');
 assert.equal(await form.getByLabel('Invitation code',{exact:true}).count(),0);
 if(!existing)await fill('Full name','Jordan Avery');
 await fill(existing?'Current password':'New password',password);
 await noOverflow(recipient);
 await assertNotStored(recipient,token);
 const joining=responseFor(recipient,path+'/accept','POST');
 await button(form,'Join workspace').press('Enter');
 const outcome=await joining;
 recipient.off('request',watch);
 assert.ok(!requested.join(' ').includes(token),'The code never travels in an address or Referer');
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
 return runWorkspace(options,async(owner,recipient,account,mobile,source)=>{
  const stamp=randomUUID(),revokedEmail='old-'+stamp+'@example.test',email='new-'+stamp+'@example.test';
  const password=' A9!'+randomUUID()+' ';
  await navigate(owner,mobile,'Workspace settings');
  const existing=await issue(owner,source.viewer.email);
  const joined=await accept(recipient,{...source.viewer,link:existing.link},true);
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
  const initial=await issue(owner,revokedEmail);
  const entry=pane.getByRole('listitem').filter({hasText:revokedEmail});
  await button(entry,'Revoke invitation').click();
  const revoking=responseFor(owner,path+'/'+initial.invitation.invitationId+'/revoke','POST');
  await button(pane,'Confirm revocation').click();
  assert.equal((await revoking).status(),200);
  await pane.getByRole('status').filter({hasText:'Invitation revoked.'}).waitFor();
  const old=await accept(recipient,{email:revokedEmail,link:initial.link,password});
  assert.ok([400,401,403,404,409,410,422].includes(old.status()),'Revoked code must be unusable');
  const {link}=await issue(owner,email);
  await checkPanel(owner,pane,{alignStart:true});
  const accepted=await accept(recipient,{email,link,password});
  assert.equal(accepted.status(),200);
  assert.equal((await accepted.json()).mfaEnrollmentRequired,true);
  await recipient.getByRole('heading',{name:'Set up multi-factor authentication'}).waitFor();
  assert.equal(await recipient.evaluate(async()=>(await fetch('/api/crm/parties')).status),401);
  const enrollment=await enrollAndRecover(recipient,null,{email,password,tenantId:account.tenantId,role:'staff'},mobile,{fromInvitation:true});
  assert.equal(enrollment.recoveryLogin,true);
  const replayed=await accept(recipient,{email,link,password});
  assert.ok([400,401,403,404,409,410,422].includes(replayed.status()),'The original invitation must be single-use');
  return {links:3,existingMembership:true,linkShownOnce:true,revocation:true,accepted:true,mfaRequired:true,memberLogin:true,singleUse:true,noOverflow:true};
 },{invitationDelivery:'link',crossTenantViewer:true,viewports:[viewport]});
}
