import {wordingModules} from './wording-test-support.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {loadFocusModule} from './load-focus-module.js';
import {declined} from './declined-support.js';

const source=name=>readFileSync(new URL('../src/production/'+name,import.meta.url),'utf8');
function component(file,react=React){
  const code=transformSync(source(file),{loader:'jsx',format:'cjs'}).code;
  const module={exports:{}};
  new Function('require','module','exports',code)(id=>id==='./loadFocus.js'?loadFocusModule(react):id==='react'?react:wordingModules[id]??{__esModule:true,default:()=>null},module,module.exports);
  return module.exports.default;
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const id=n=>'40000000-0000-4000-8000-'+String(n).padStart(12,'0');
const base='/auth/teams';
const member={coreProfile:'member',coreTitle:null,coreExport:false,coreBulk:false};
const staff={identityId:id(1),displayName:'Renée',version:3,role:'staff',status:'active',...member};
const viewer={...staff,identityId:id(2),displayName:'Jo',role:'viewer'};
const admin={...staff,identityId:id(3),displayName:'Alex',role:'admin'};
const team={teamId:id(4),name:'Outreach',identityIds:[staff.identityId,viewer.identityId],version:1,archived:false};
const page=(teams=[],members=[staff,viewer,admin])=>({teams,members});
const fail=status=>Object.assign(new Error('private backend diagnostics'),{status});
function harness(handle=()=>page(),role='owner'){
  const calls=[];
  const props={role,client:{async request(path,options={}){calls.push({path,...options});return handle(path,options);}}};
  const values=[],deps=[],cleanup=[];let index=0,effects=[];
  const Viewer=component('WorkspaceTeams.jsx',{...React,
    useState(initial){
      const i=index++;if(!(i in values))values[i]=typeof initial==='function'?initial():initial;
      return [values[i],value=>{values[i]=typeof value==='function'?value(values[i]):value;}];
    },
    useRef(initial){return values[index++]??={current:initial};},
    useEffect(fn,next){
      const i=index++;
      if(!deps[i]||next.some((value,j)=>value!==deps[i][j]))effects.push(()=>{cleanup[i]?.();deps[i]=next;cleanup[i]=fn();});
    }
  });
  function render(){
    index=0;effects=[];const tree=Viewer(props);
    for(const effect of effects)effect();
    return tree;
  }
  function find(node,name){
    if(!node||typeof node!=='object')return null;
    if(node.props?.name===name||node.props?.['aria-label']===name||node.type==='button'&&node.props.children===name)return node;
    for(const child of React.Children.toArray(node.props?.children)){const match=find(child,name);if(match)return match;}
    return null;
  }
  const field=name=>find(render(),name);
  return {calls,props,field,html:()=>renderToStaticMarkup(render()),unmount:()=>cleanup.forEach(fn=>fn?.()),
    change(name,value){field(name).props.onChange({target:{name,value,checked:value}});},
    submit(name){return field(name).props.onSubmit({preventDefault(){}});},
    click(name){return field(name).props.onClick({preventDefault(){}});}
  };
}
const ready=async(...args)=>{const h=harness(...args);h.html();await tick();return h;};


function draft(h){
  h.change('name',' Outreach ');h.change('Include Renée',true);h.change('Include Jo',true);h.submit('Team roster');
}
function manager(h){
  h.change('identityId',staff.identityId);h.change('coreProfile','manager');
}

test('teams are owner only, invalid snapshots fail closed and empty results allow empty rosters',async()=>{
  for(const role of ['staff','admin','viewer']){
    const h=await ready(undefined,role);assert.equal(h.calls.length,0);assert.equal(h.html(),'');
  }
  for(const response of [null,{},page([team],[staff]),page([team,team]),page([],[staff,staff]),page([],[{...staff,role:'owner'}]),page([],[{...staff,coreExport:true}])]){
    const h=await ready(()=>response);assert.match(h.html(),/role="alert"/);assert.equal(h.field('Team roster'),null);
  }
  const h=await ready(()=>page([],[]));assert.match(h.html(),/No teams/);assert.ok(h.field('Team roster'));assert.equal(h.field('Manager access'),null);
});
test('team preview conveys no permissions and saves only a normalized name and distinct reviewed roster once',async()=>{
  const h=await ready((path,options)=>options.method?{team}:page());
  assert.equal(h.calls[0].path,base);assert.equal(h.field('Save team'),null);
  draft(h);assert.equal(h.calls.length,1);assert.match(h.html(),/Review team/);assert.match(h.html(),/does not change access/i);
  const original=h.field('Save team').props.onClick;
  h.click('Cancel review');await original();assert.equal(h.calls.length,1);
  h.submit('Team roster');const save=h.field('Save team').props.onClick;
  await Promise.all([save(),save()]);
  assert.equal(h.calls.length,2);assert.equal(h.calls[1].method,'POST');assert.equal(h.calls[1].path,base);
  assert.deepEqual(h.calls[1].body,{name:team.name,identityIds:team.identityIds});
  assert.match(h.html(),/Team saved\./);assert.ok(h.field('Edit Outreach'));
});
test('team rename, archive and restore use exact roster and saved versions, names remain unique',async()=>{
  let current=team;
  const h=await ready((path,options)=>{
    if(!options.method)return page([team]);
    current={...current,version:current.version+1,name:options.body.name,archived:options.body.archived};
    return {team:current};
  });
  h.change('name','outreach');h.submit('Team roster');assert.match(h.html(),/role="alert"/);assert.equal(h.field('Save team'),null);
  for(const [name,archived] of [['Food bank',true],['Food bank',false]]){
    const before=current;h.click('Edit '+before.name);h.change('name',name);h.change('archived',archived);
    h.submit('Team roster');await h.click('Save team');
    assert.equal(h.calls.at(-1).path,base+'/'+team.teamId);
    assert.deepEqual(h.calls.at(-1).body,{expectedVersion:before.version,name,identityIds:team.identityIds,archived});
    assert.match(h.html(),/Team saved\./);
  }
});
test('only staff can receive Manager, independent optional grants default off, and title is trimmed NFC',async()=>{
  for(const grant of ['coreExport','coreBulk']){
    const promoted={...staff,coreProfile:'manager',[grant]:true,coreTitle:'Café lead',version:4};
    const h=await ready((path,options)=>options.method?{member:promoted}:page());
    const select=renderToStaticMarkup(h.field('identityId'));assert.match(select,/Renée/);assert.doesNotMatch(select,/Alex|Jo/);
    h.change('identityId',admin.identityId);assert.equal(h.field('coreProfile'),null);
    manager(h);for(const key of ['coreExport','coreBulk'])assert.equal(h.field(key).props.checked,false);
    h.change(grant,true);h.change('coreTitle',' Café lead ');h.submit('Manager access');
    assert.equal(h.calls.length,1);assert.match(h.html(),/organization-wide/i);
    assert.match(h.html(),/CSV exports/);assert.match(h.html(),/Bulk tag and list changes/);
    await h.click('Save access');
    assert.equal(h.calls[1].path,base+'/access/'+staff.identityId);
    assert.deepEqual(h.calls[1].body,{expectedVersion:3,...member,coreProfile:'manager',[grant]:true,coreTitle:'Café lead'});
    assert.match(h.html(),/Access saved\./);
  }
});
test('returning Manager to Member clears both permissions and title, never offers a no-op',async()=>{
  const promoted={...staff,coreProfile:'manager',coreTitle:'Lead',coreExport:true,coreBulk:true};
  const h=await ready((path,options)=>options.method?{member:{...staff,version:4}}:page([],[promoted]));
  h.change('identityId',staff.identityId);h.submit('Manager access');assert.equal(h.field('Save access'),null);
  h.change('coreProfile','member');assert.equal(h.field('coreTitle'),null);h.submit('Manager access');await h.click('Save access');
  assert.deepEqual(h.calls[1].body,{expectedVersion:3,...member});assert.match(h.html(),/Access saved\./);
});
test('stale, denied and unconfirmed saves cannot claim success or reuse a review',async()=>{
  for(const result of [409,403,500,{team:{...team,identityIds:[]}}]){
    const h=await ready((path,options)=>{
      if(!options.method)return page();if(typeof result==='number')throw fail(result);return result;
    });
    draft(h);const save=h.field('Save team').props.onClick;await save();await save();
    assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Team saved|private backend/);
    assert.equal(h.field('Save team'),null);assert.equal(h.calls.filter(call=>call.method).length,1);
    await h.click('Refresh teams');assert.ok(h.field('Team roster'));
  }
});
test('a role change aborts pending work and invalidates the previous owner’s confirmation',async()=>{
  const pending=Promise.withResolvers(),h=await ready((path,options)=>options.method?pending.promise:page());
  manager(h);h.submit('Manager access');const save=h.field('Save access').props.onClick;
  const request=save();h.props.role='staff';assert.equal(h.html(),'');assert.ok(h.calls.at(-1).signal.aborted);
  pending.resolve({member:{...staff,coreProfile:'manager',version:4}});await request;await save();
  assert.equal(h.calls.length,2);assert.equal(h.html(),'');
});
test('access review warns about session loss, and a mismatched grant cannot be reported as saved',async()=>{
  const h=await ready((path,options)=>options.method?{member:{...staff,coreProfile:'manager',coreBulk:true,version:4}}:page());
  manager(h);h.submit('Manager access');
  assert.match(h.html(),/ends this member’s active sessions in this workspace/);
  await h.click('Save access');assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Access saved/);
});

const savedRole={roleId:id(91),name:'Café lead',version:1,coreExport:true,coreBulk:false,archived:false,assignedCount:0};
const linked={...staff,coreProfile:'manager',coreTitle:savedRole.name,coreExport:true,coreRoleId:savedRole.roleId,version:4};
const withRoles=(roles=[savedRole],members=[staff])=>({...page([],members),roles});
function draftRole(h){
  h.change('roleName',' Café lead ');h.change('roleExport',true);h.submit('Manager role');
}
function assignRole(h){
  h.change('identityId',staff.identityId);h.change('roleId',savedRole.roleId);h.submit('Manager access');
}

test('owners preview normalized reusable Manager roles with separate grants and save exactly once',async()=>{
  const h=await ready((path,options)=>options.method?{role:savedRole}:withRoles([]));
  assert.equal(h.field('roleExport').props.checked,false);assert.equal(h.field('roleBulk').props.checked,false);
  draftRole(h);assert.equal(h.calls.length,1);assert.match(h.html(),/organization-wide/i);assert.match(h.html(),/Café lead/);
  const stale=h.field('Save role').props.onClick;h.click('Cancel review');await stale();assert.equal(h.calls.length,1);
  h.submit('Manager role');const save=h.field('Save role').props.onClick;await Promise.all([save(),save()]);
  assert.equal(h.calls.length,2);assert.equal(h.calls[1].path,base+'/roles');assert.equal(h.calls[1].method,'POST');
  assert.deepEqual(h.calls[1].body,{name:savedRole.name,coreExport:true,coreBulk:false});
  assert.match(h.html(),/Manager role saved\./);assert.ok(h.field('Edit role '+savedRole.name));
});
test('only unassigned roles may be renamed, archived or restored, and archive removes the assignment option',async()=>{
  let current=savedRole;
  const h=await ready((path,options)=>{
    if(!options.method)return withRoles();
    const {expectedVersion,...patch}=options.body;current={...current,...patch,version:expectedVersion+1};return {role:current};
  });
  h.change('identityId',staff.identityId);
  for(const archived of [true,false]){
    const before=current;h.click('Edit role '+before.name);h.change('roleName','List lead');
    h.change('roleExport',false);h.change('roleBulk',true);h.change('roleArchived',archived);
    h.submit('Manager role');await h.click('Save role');
    assert.equal(h.calls.at(-1).path,base+'/roles/'+savedRole.roleId);
    assert.deepEqual(h.calls.at(-1).body,{name:'List lead',expectedVersion:before.version,coreBulk:true,coreExport:false,archived});
    assert.equal(renderToStaticMarkup(h.field('roleId')).includes('List lead'),!archived);
  }
});
test('role assignment sends only reviewed versions and identity, then individual settings detach even if equivalent',async()=>{
  const h=await ready((path,options)=>{
    if(!options.method)return withRoles();
    if(options.body.roleId)return {member:linked};
    const {coreRoleId,...other}=linked;return {member:{...other,version:5}};
  });
  assignRole(h);assert.equal(h.field('coreBulk'),null);assert.equal(h.field('coreExport'),null);
  assert.match(h.html(),/ends this member’s active sessions/);assert.match(h.html(),/organization-wide/);
  assert.match(h.html(),/On · Manual exports/);assert.match(h.html(),/Bulk tag and list changes<\/dt><dd>Off/);
  await h.click('Save access');assert.equal(h.calls[1].path,base+'/access/'+staff.identityId);
  assert.deepEqual(h.calls[1].body,{expectedVersion:staff.version,roleId:savedRole.roleId,roleVersion:1});
  assert.equal(h.field('Edit role '+savedRole.name).props.disabled,true);assert.match(h.html(),/Access saved/);
  h.submit('Manager access');assert.equal(h.field('Save access'),null);
  h.change('roleId','');assert.equal(h.field('coreExport').props.checked,true);h.submit('Manager access');
  assert.match(h.html(),/detach/i);await h.click('Save access');
  assert.deepEqual(h.calls[2].body,{expectedVersion:4,coreProfile:'manager',coreTitle:savedRole.name,coreExport:true,coreBulk:false});
  assert.equal(h.field('Edit role '+savedRole.name).props.disabled,false);assert.match(h.html(),/Access saved/);
});
test('duplicate, malformed and over-limit role drafts never send, invalid links fail closed',async()=>{
  const h=await ready(()=>withRoles());
  for(const name of ['','x'.repeat(61),'line\nbreak','\ud800',' CAFÉ LEAD ']){
    h.change('roleName',name);h.submit('Manager role');assert.equal(h.field('Save role'),null);assert.match(h.html(),/role="alert"/);
  }
  const max=await ready(()=>withRoles(Array.from({length:100},(_,i)=>({...savedRole,roleId:id(100+i),name:'Role '+i,archived:true}))));
  draftRole(max);assert.equal(max.field('Save role'),null);assert.match(max.html(),/100 roles/);
  for(const bad of [withRoles([savedRole,savedRole]),withRoles([],[linked]),withRoles([savedRole],[linked]),
    withRoles([{...savedRole,assignedCount:1}],[{...linked,coreBulk:true}]),withRoles([{...savedRole,archived:true,assignedCount:1}])]){
    const view=await ready(()=>bad);assert.match(view.html(),/role="alert"/);assert.equal(view.field('Manager role'),null);
  }
});
test('stale roles and mismatched grants or links cannot produce a false success',async()=>{
  for(const response of [409,{role:{...savedRole,coreBulk:true}},{member:{...linked,coreRoleId:id(501)}},{member:{...linked,coreExport:false}}]){
    const h=await ready((path,options)=>{
      if(!options.method)return withRoles(response.role?[]:[savedRole]);
      if(response===409)throw fail(response);return response;
    });
    if(response.role){draftRole(h);await h.click('Save role');}else{assignRole(h);await h.click('Save access');}
    assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Access saved|Manager role saved|private backend/);
    assert.equal(h.field('Save role'),null);assert.equal(h.field('Save access'),null);
  }
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on teams shows the shared sentence, not an owner or access warning',async()=>{
  const h=await ready(()=>{throw staleSignIn();});
  assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(h.html(),/Only owners|Check your access/);
});
test('a cancelled confirmation keeps the team draft and its review',async()=>{
  const h=await ready((path,options)=>{if(options.method)declined();return page();});
  draft(h);await h.click('Save team');
  assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());
  assert.ok(h.field('Save team'));assert.equal(h.field('name').props.value,' Outreach ');
});
