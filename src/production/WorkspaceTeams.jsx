import React, {useEffect, useRef, useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {signInAgain} from '../../shared/signInAgain.js';
import './WorkspaceTeams.css';
import './WorkspaceSystem.css';

const path = '/auth/teams';
const memberProfile = {coreProfile: 'member', coreExport: false, coreBulk: false, coreTitle: null};
const blank = {name: '', identityIds: [], archived: false};
const newRole = {name: '', coreExport: false, coreBulk: false, archived: false};
const empty = {
  managerRoles: [], roleDraft: newRole,
  ready: false, busy: '', teams: [], members: [], team: blank, access: null,
  review: null, error: '', notice: '', focus: '',
};
const roles = {admin: 'Admin', staff: 'Staff', viewer: 'Viewer'};
const id = value => typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
const version = value => Number.isSafeInteger(value) && value > 0;
const clean = value => value.trim().normalize('NFC');
const valid = (value, limit) => typeof value === 'string' && clean(value).length > 0
  && value.length <= limit && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const key = name => clean(name).toLowerCase();
const sameAccess = (a, b) => Object.keys(memberProfile).every(field => a[field] === b[field]);
const roleAccess = item => ({coreTitle: item.name, coreProfile: 'manager', coreExport: item.coreExport, coreBulk: item.coreBulk});
const unique = values => new Set(values).size === values.length;

function validRole(row) {
  return id(row?.roleId) && version(row.version) && valid(row.name, 60) && row.name.isWellFormed()
    && typeof row.coreExport === 'boolean' && typeof row.coreBulk === 'boolean' && typeof row.archived === 'boolean'
    && Number.isSafeInteger(row.assignedCount) && row.assignedCount >= 0 && (!row.archived || row.assignedCount === 0);
}
function validRoles(items, members) {
  if (!Array.isArray(items) || items.length > 100 || !items.every(validRole)
    || !unique(items.map(item => item.roleId)) || !unique(items.map(item => key(item.name)))) return false;
  const links = new Map();
  for (const row of members) {
    if (row.coreRoleId == null) continue;
    const item = items.find(item => item.roleId === row.coreRoleId);
    if (!item || item.archived || !sameAccess(row, roleAccess(item))) return false;
    links.set(item.roleId, (links.get(item.roleId) || 0) + 1);
  }
  return items.every(item => item.assignedCount >= (links.get(item.roleId) || 0));
}
function validMember(row) {
  return id(row?.identityId) && version(row.version) && valid(row.displayName, 200) && row.status === 'active'
    && Object.hasOwn(roles, row.role) && (sameAccess(row, memberProfile)
      || (row.role === 'staff' && row.coreProfile === 'manager' && typeof row.coreExport === 'boolean'
        && typeof row.coreBulk === 'boolean' && (row.coreTitle === null || valid(row.coreTitle, 60))));
}
function validTeam(row, members) {
  return id(row?.teamId) && version(row.version) && valid(row.name, 80) && typeof row.archived === 'boolean'
    && Array.isArray(row.identityIds) && row.identityIds.length <= members.size
    && unique(row.identityIds) && row.identityIds.every(identity => members.has(identity));
}
function failure(cause, writing) {
  if (signInAgain(cause)) return signInAgain(cause);
  if ([401, 403, 428].includes(cause?.status)) return 'Only owners with a recent sign-in can manage teams. Check your access and sign in again.';
  if (cause?.code === 'CORE_MEMBER_LIMIT') return 'This workspace exceeds the limit of 500 active members for team management.';
  if (cause?.code === 'CORE_TEAM_LIMIT') return 'This workspace has reached the limit of 100 teams, including archived teams.';
  if (cause?.code === 'CORE_ROLE_LIMIT') return 'This workspace has reached the limit of 100 roles, including archived roles.';
  if (cause?.status === 409) return 'The team name, roster, Manager role or member access changed. Refresh teams and review the latest settings.';
  return writing ? 'We couldn’t confirm the save. Refresh teams and check the current settings before trying again.'
    : 'Team information is unavailable. Refresh teams to try again.';
}

export default function WorkspaceTeams({client, role}) {
  const [state, setState] = useState(empty);
  const session = useRef(null), destination = useRef(null);
  const hold=useLoadFocus();
  const current = token => token && session.current === token && !token.signal.aborted;
  function update(token, patch) {
    if (!current(token)) return;
    token.state = {...token.state, error: '', notice: '', focus: '', ...patch};
    setState(token.state);
  }
  async function load(token, focus = false) {
    if (!current(token) || token.state.busy || token.state.review) return;
    if (focus) hold.start();
    update(token, {...empty, busy: 'Loading teams…'});
    try {
      const {teams, members, roles: managerRoles = []} = await client.request(path, {signal: token.signal});
      if (!Array.isArray(members) || members.length > 500 || !members.every(validMember)) throw new Error();
      const ids = new Set(members.map(row => row.identityId));
      if (ids.size !== members.length || !Array.isArray(teams) || teams.length > 100
        || !teams.every(row => validTeam(row, ids)) || !unique(teams.map(row => row.teamId))) throw new Error();
      if (!validRoles(managerRoles, members)) throw new Error();
      update(token, {teams, members, managerRoles, ready: true, busy: '', focus: focus && hold.settle() ? 'heading' : ''});
    } catch (cause) {
      update(token, {...empty, error: failure(cause, false), focus: focus && hold.settle() ? 'message' : ''});
    }
  }
  useEffect(() => {
    if (role !== 'owner') return;
    const controller = new AbortController();
    const token = {client, signal: controller.signal, state: empty};
    session.current = token;
    load(token);
    return () => {session.current = null; controller.abort();};
  }, [client, role]);
  useEffect(() => {
    const free = hold.claim();
    if (free && state.focus) destination.current?.focus();
  }, [state]);

  if (role !== 'owner') return null;
  const token = session.current;
  if (token?.client !== client || token.state !== state) return <p role="status">Loading teams…</p>;
  const {members, teams, team, managerRoles, roleDraft, access, review, busy, ready, error, notice} = state;
  const people = new Map(members.map(row => [row.identityId, row]));
  const names = new Map();
  for (const row of members) names.set(key(row.displayName), (names.get(key(row.displayName)) || 0) + 1);
  const label = row => names.get(key(row.displayName)) > 1 ? row.displayName + ' · ' + row.identityId : row.displayName;
  const staff = members.filter(row => row.role === 'staff');
  const locked = Boolean(review || busy);
  const editable = () => current(token) && token.state === state && ready && !locked;
  const focus = name => state.focus === name ? {ref: destination, tabIndex: -1} : {};
  const control = name => state.focus === name ? destination : undefined;
  const fail = error => update(token, {error, focus: 'message'});

  function editTeam(patch) {
    if (editable()) update(token, {team: {...team, ...patch}});
  }
  function editRole(patch) {
    if (editable() && !roleDraft.assignedCount) update(token, {roleDraft: {...roleDraft, ...patch}});
  }
  function reviewRole(event) {
    event.preventDefault();
    if (!editable() || roleDraft.assignedCount) return;
    const name = clean(roleDraft.name);
    if (!valid(name, 60) || !name.isWellFormed()) return fail('Enter a role name of 1 to 60 characters without line breaks.');
    if (managerRoles.some(item => item.roleId !== roleDraft.roleId && key(item.name) === key(name)))
      return fail('Choose another name. Active and archived roles must have different names.');
    if (!roleDraft.roleId && managerRoles.length >= 100) return fail('This workspace already has 100 roles, including archived roles.');
    const body = {name, coreExport: roleDraft.coreExport, coreBulk: roleDraft.coreBulk};
    if (roleDraft.roleId) Object.assign(body, {expectedVersion: roleDraft.version, archived: roleDraft.archived});
    update(token, {review: {kind: 'role', body}, focus: 'review'});
  }
  function editAccess(event) {
    if (!editable()) return;
    const {name, value, checked} = event.target;
    if (name === 'identityId') {
      const person = people.get(value);
      update(token, {access: person?.role === 'staff' ? {...person} : null});
    } else if (access && name === 'roleId') {
      const item = managerRoles.find(row => row.roleId === value && !row.archived);
      if (item) update(token, {access: {...access, ...roleAccess(item), coreRoleId: value}});
      else if (!value) update(token, {access: {...access, coreRoleId: null}});
    } else if (access?.coreRoleId) return;
    else if (access && name === 'coreProfile' && ['manager', 'member'].includes(value)) {
      update(token, {access: {...access, ...memberProfile, coreProfile: value}});
    } else if (access?.coreProfile === 'manager' && ['coreTitle', 'coreExport', 'coreBulk'].includes(name)) {
      update(token, {access: {...access, [name]: name === 'coreTitle' ? value : checked}});
    }
  }
  function reviewTeam(event) {
    event.preventDefault();
    if (!editable()) return;
    const name = clean(team.name);
    if (!valid(name, 80)) return fail('Enter a team name of 1 to 80 characters.');
    if (teams.some(item => item.teamId !== team.teamId && key(item.name) === key(name)))
      return fail('Choose another name. Active and archived teams must have different names.');
    if (!team.teamId && teams.length >= 100) return fail('This workspace already has 100 teams, including archived teams.');
    const body = {name, identityIds: [...team.identityIds]};
    if (team.teamId) Object.assign(body, {expectedVersion: team.version, archived: team.archived});
    update(token, {review: {kind: 'team', body}, focus: 'review'});
  }
  function reviewAccess(event) {
    event.preventDefault();
    if (!editable()) return;
    if (!access) return fail('Choose a staff member.');
    const {identityId, version, coreProfile, coreExport, coreBulk} = access;
    const coreTitle = clean(access.coreTitle ?? '') || null;
    if (coreTitle !== null && !valid(coreTitle, 60)) return fail('Use a title of up to 60 characters without line breaks.');
    const original = people.get(identityId);
    const effective = {coreProfile, coreExport, coreBulk, coreTitle};
    const linkedRole = managerRoles.find(row => row.roleId === access.coreRoleId && !row.archived);
    if (access.coreRoleId && (!linkedRole || !sameAccess(effective, roleAccess(linkedRole)))) return fail('Refresh teams to check the selected role.');
    if ((original.coreRoleId ?? null) === (access.coreRoleId ?? null) && sameAccess(original, effective))
      return fail('This member already has these settings. Choose a change to review.');
    const body = linkedRole ? {expectedVersion: version, roleId: linkedRole.roleId, roleVersion: linkedRole.version}
      : {expectedVersion: version, ...effective};
    update(token, {review: {kind: 'access', body, effective}, focus: 'review'});
  }

  async function save() {
    if (!current(token) || !review || token.state.review !== review || token.state.busy) return;
    const {kind, body} = review;
    update(token, {busy: 'Saving…'});
    try {
      const suffix = kind === 'access' ? '/access/' + access.identityId
        : kind === 'role' ? '/roles' + (roleDraft.roleId ? '/' + roleDraft.roleId : '')
          : team.teamId ? '/' + team.teamId : '';
      const result = await client.request(path + suffix, {method: 'POST', body, signal: token.signal});
      if (!current(token)) return;
      const common = {review: null, busy: '', focus: 'message'};
      if (kind === 'team') {
        const saved = result?.team;
        if (!validTeam(saved, people) || saved.name !== body.name || saved.archived !== team.archived
          || saved.version !== (team.version ?? 0) + 1 || saved.identityIds.length !== body.identityIds.length
          || !saved.identityIds.every(identity => body.identityIds.includes(identity))
          || (team.teamId ? saved.teamId !== team.teamId : teams.some(item => item.teamId === saved.teamId))) throw new Error();
        const updated = team.teamId ? teams.map(row => row.teamId === team.teamId ? saved : row) : [saved, ...teams];
        update(token, {...common, teams: updated, team: blank, notice: 'Team saved.'});
      } else if (kind === 'role') {
        const saved = result?.role;
        if (!validRole(saved) || saved.name !== body.name || saved.archived !== roleDraft.archived || saved.assignedCount
          || saved.version !== (roleDraft.version ?? 0) + 1 || saved.coreExport !== body.coreExport || saved.coreBulk !== body.coreBulk
          || (roleDraft.roleId ? saved.roleId !== roleDraft.roleId : managerRoles.some(row => row.roleId === saved.roleId))) throw new Error();
        const updated = roleDraft.roleId ? managerRoles.map(row => row.roleId === saved.roleId ? saved : row) : [saved, ...managerRoles];
        update(token, {...common, managerRoles: updated, roleDraft: newRole, notice: 'Manager role saved.',
          access: access?.coreRoleId === saved.roleId ? null : access});
      } else {
        const saved = result?.member;
        if (!validMember(saved) || saved.identityId !== access.identityId || saved.role !== 'staff'
          || saved.version !== access.version + 1 || !sameAccess(saved, review.effective)
          || (saved.coreRoleId ?? null) !== (body.roleId ?? null)) throw new Error();
        const updated = members.map(row => row.identityId === saved.identityId ? saved : row);
        const previous = people.get(saved.identityId).coreRoleId;
        const nextRoles = managerRoles.map(row => ({...row,
          assignedCount: row.assignedCount + Number(row.roleId === saved.coreRoleId) - Number(row.roleId === previous)}));
        if (!validRoles(nextRoles, updated)) throw new Error();
        update(token, {...common, members: updated, managerRoles: nextRoles, access: saved, notice: 'Access saved.',
          roleDraft: saved.coreRoleId && roleDraft.roleId === saved.coreRoleId ? newRole : roleDraft});
      }
    } catch (cause) {
      // Refused for an old sign-in: nothing was saved, so the draft and its review stay.
      if (signInAgain(cause)) return update(token, {busy: '', error: signInAgain(cause), focus: 'message'});
      update(token, {...empty, error: failure(cause, true), focus: 'message'});
    }
  }

  function grants(settings) {
    return <dl>
      <dt>Manager title</dt><dd>{settings.coreTitle || 'None'}</dd>
      <dt>CSV exports</dt><dd>{settings.coreExport ? 'On · Manual exports of staff-visible Core data' : 'Off'}</dd>
      <dt>Bulk tag and list changes</dt><dd>{settings.coreBulk ? 'On' : 'Off'}</dd>
    </dl>;
  }
  function controls() {
    return <div className="team-actions">
      <button type="button" disabled={Boolean(busy)} onClick={() => {
        if (current(token) && token.state.review === review && !token.state.busy)
          update(token, {review: null, focus: review.kind});
      }}>Cancel review</button>
      <button type="button" disabled={Boolean(busy)} onClick={save}>{review.kind === 'team' ? 'Save team' : review.kind === 'role' ? 'Save role' : 'Save access'}</button>
    </div>;
  }

  return <section className="workspace-teams" aria-labelledby="teams-title">
    <div className="team-heading">
      <h2 id="teams-title" {...focus('heading')}>Teams &amp; manager access</h2>
      <button type="button" disabled={locked} onClick={() => load(token, true)}>Refresh teams</button>
    </div>
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert" className="prod-inline-error" {...focus('message')}>{error}</p>}
    {notice && <p role="status" className="prod-notice" {...focus('message')}>{notice}</p>}
    {ready && <>
      <div className="team-panel">
        <h3>Teams</h3>
        <p>Team membership organizes people. It does not change access.</p>
        {teams.length ? <ul aria-label="Teams">
          {teams.map(item => <li key={item.teamId}>
            <div>
              <strong>{item.name}</strong> · {item.archived ? 'Archived' : 'Active'}
              <p>{item.identityIds.map(identity => label(people.get(identity))).join(', ') || 'No members'}</p>
            </div>
            <button type="button" disabled={locked} aria-label={'Edit ' + item.name}
              onClick={() => editable() && update(token, {team: item, focus: 'name'})}>Edit</button>
          </li>)}
        </ul> : <p>No teams yet.</p>}
        <form aria-label="Team roster" onSubmit={reviewTeam}>
          <fieldset disabled={locked}>
            <legend>{team.teamId ? 'Edit team' : 'Create a team'}</legend>
            <label>Team name<input name="name" value={team.name} maxLength={80} ref={control('name')}
              onChange={event => editTeam({name: event.target.value})}/></label>
            {members.length > 0 && <fieldset>
              <legend>Roster · {team.identityIds.length} selected</legend>
              <div className="team-roster">
                {members.map(row => <label className="team-check" key={row.identityId}>
                  <input type="checkbox" aria-label={'Include ' + label(row)} checked={team.identityIds.includes(row.identityId)}
                    onChange={event => editTeam({identityIds: event.target.checked
                      ? [...team.identityIds, row.identityId] : team.identityIds.filter(identity => identity !== row.identityId)})}/>
                  <span>{label(row)} · {roles[row.role]}</span>
                </label>)}
              </div>
            </fieldset>}
            {team.teamId && <label className="team-check">
              <input type="checkbox" name="archived" checked={team.archived} onChange={event => editTeam({archived: event.target.checked})}/>
              Archive team
            </label>}
            <div className="team-actions">
              <button type="submit" ref={control('team')}>Review team</button>
              {team.teamId && <button type="button" onClick={() => editable() && update(token, {team: blank, focus: 'name'})}>Cancel edit</button>}
            </div>
          </fieldset>
        </form>
        {review?.kind === 'team' && <div className="team-review" role="group" aria-labelledby="team-review">
          <h4 id="team-review" {...focus('review')}>Review team</h4>
          <p><strong>{review.body.name}</strong> · {team.archived ? 'Archived' : 'Active'}</p>
          <p>Roster after saving ({review.body.identityIds.length})</p>
          <p>{review.body.identityIds.map(identity => label(people.get(identity))).join(', ') || 'No members'}</p>
          <p>{team.archived && 'Archiving keeps this roster. '}Team membership does not change access.</p>
          {controls()}
        </div>}
      </div>
      <div className="team-panel">
        <h3>Manager roles</h3>
        <p>Save a set of permissions to reuse for staff. Assign roles under Manager access.</p>
        {managerRoles.length > 0 && <ul aria-label="Manager roles">
          {managerRoles.map(item => <li key={item.roleId}>
            <div>
              <strong>{item.name}</strong> · {item.archived ? 'Archived' : item.assignedCount + ' assigned'}
              <p>CSV exports {item.coreExport ? 'on' : 'off'} · Bulk changes {item.coreBulk ? 'on' : 'off'}</p>
              {item.assignedCount > 0 && <p>Reassign members or switch to individual settings before editing or archiving.</p>}
            </div>
            <button type="button" disabled={locked || item.assignedCount > 0} aria-label={'Edit role ' + item.name}
              onClick={() => editable() && !item.assignedCount && update(token, {roleDraft: item, focus: 'roleName'})}>Edit role</button>
          </li>)}
        </ul>}
        <form aria-label="Manager role" onSubmit={reviewRole}>
          <fieldset disabled={locked}>
            <legend>{roleDraft.roleId ? 'Edit Manager role' : 'Create a Manager role'}</legend>
            <label>Role name<input name="roleName" maxLength={60} value={roleDraft.name} ref={control('roleName')}
              onChange={event => editRole({name: event.target.value})}/></label>
            <div className="team-role-grants">
              <label className="team-check"><input type="checkbox" name="roleExport" checked={roleDraft.coreExport}
                onChange={event => editRole({coreExport: event.target.checked})}/>Allow CSV exports</label>
              <label className="team-check"><input type="checkbox" name="roleBulk" checked={roleDraft.coreBulk}
                onChange={event => editRole({coreBulk: event.target.checked})}/>Allow bulk tag and list changes</label>
            </div>
            {roleDraft.roleId && <label className="team-check"><input type="checkbox" name="roleArchived" checked={roleDraft.archived}
              onChange={event => editRole({archived: event.target.checked})}/>Archive role</label>}
            <div className="team-actions">
              <button type="submit" ref={control('role')}>Review role</button>
              {roleDraft.roleId && <button type="button" onClick={() => editable() && update(token, {roleDraft: newRole, focus: 'roleName'})}>Cancel role edit</button>}
            </div>
          </fieldset>
        </form>
        {review?.kind === 'role' && <div className="team-review" role="group" aria-labelledby="role-review">
          <h4 id="role-review" {...focus('review')}>Review Manager role</h4>
          <p>{roleDraft.archived ? 'Archived roles cannot be assigned.' : 'This role gives organization-wide Manager access when assigned.'} Saving the role does not change anyone’s access.</p>
          {grants(roleAccess(review.body))}
          {controls()}
        </div>}
      </div>
      <div className="team-panel">
        <h3>Manager access</h3>
        <p>Managers can perform Core operations across the organization. CSV exports and bulk changes each require a separate grant.</p>
        {staff.length ? <form aria-label="Manager access" onSubmit={reviewAccess}>
          <fieldset disabled={locked}>
            <legend className="sr-only">Access for a staff member</legend>
            <div className="team-select"><label htmlFor="team-member">Staff member</label><select id="team-member" name="identityId" value={access?.identityId ?? ''} onChange={editAccess}>
              <option value="">Choose a staff member</option>
              {staff.map(row => <option key={row.identityId} value={row.identityId}>{label(row)}{row.coreProfile === 'manager' ? ' · Manager' : ''}</option>)}
            </select></div>
            {access && <>
              <div className="team-select"><label htmlFor="team-role-id">Manager role</label>
                <select id="team-role-id" name="roleId" value={access.coreRoleId ?? ''} onChange={editAccess}>
                  <option value="">Individual settings</option>
                  {managerRoles.filter(item => !item.archived).map(item => <option key={item.roleId} value={item.roleId}>{item.name}</option>)}
                </select>
              </div>
              {access.coreRoleId ? <div className="team-role-summary">
                <p>Manager access applies organization-wide. Choose Individual settings to customize this member’s permissions.</p>
                {grants(access)}
              </div> : <>
              <div className="team-select"><label htmlFor="team-profile">Access profile</label><select id="team-profile" name="coreProfile" value={access.coreProfile} onChange={editAccess}>
                <option value="member">Member</option><option value="manager">Manager</option>
              </select></div>
              {access.coreProfile === 'manager' && <>
                <label>Manager title<input name="coreTitle" value={access.coreTitle ?? ''} onChange={editAccess}
                  aria-describedby="manager-title-hint" maxLength={60}/></label>
                <small id="manager-title-hint">Optional, up to 60 characters. The title does not grant access.</small>
                <label className="team-check"><input name="coreExport" type="checkbox" checked={access.coreExport}
                  onChange={editAccess} aria-describedby="manager-csv-hint"/>Allow CSV exports</label>
                <small id="manager-csv-hint">Manual exports of Core data visible to staff.</small>
                <label className="team-check"><input name="coreBulk" type="checkbox" checked={access.coreBulk}
                  onChange={editAccess}/>Allow bulk tag and list changes</label>
              </>}
              </>}
              <div className="team-actions"><button type="submit" ref={control('access')}>Review access</button></div>
            </>}
          </fieldset>
        </form> : <p>No active staff members are available.</p>}
        {review?.kind === 'access' && <div className="team-review" role="group" aria-labelledby="manager-review">
          <h4 id="manager-review" {...focus('review')}>Review access for {label(access)}</h4>
          {review.body.roleId ? <p>Assign Manager role <strong>{review.effective.coreTitle}</strong> · version {review.body.roleVersion}</p>
            : people.get(access.identityId).coreRoleId && <p>Detach this member from the saved role and use individual settings.</p>}
          <p>{review.effective.coreProfile === 'manager'
            ? 'Manager access applies organization-wide, including outside the selected person’s teams.'
            : 'Member restores standard staff access and removes the Manager title and both optional grants.'}</p>
          <p>Saving ends this member’s active sessions in this workspace. They’ll need to sign in again.</p>
          {grants(review.effective)}
          {controls()}
        </div>}
      </div>
    </>}
  </section>;
}
