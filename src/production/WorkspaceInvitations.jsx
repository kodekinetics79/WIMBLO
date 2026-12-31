import React, {useEffect, useRef, useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {signInAgain} from '../../shared/signInAgain.js';
import {zonedTime} from './workspaceTime.js';

const path = '/auth/invitations';
const roles = {viewer: 'Viewer', staff: 'Staff', admin: 'Admin'};
const statuses = {pending: 'Pending', expired: 'Expired', revoked: 'Revoked', consumed: 'Accepted'};
const empty = {rows: [], cursor: null, available: false, loaded: false, email: '', role: 'viewer',
  review: null, link: null, linked: false, copy: '', busy: '', error: '', notice: '', focus: ''};
const uuid = value => typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
const address = value => typeof value === 'string' && value.length <= 320
  && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/u.test(value) && !/[\u0000-\u001f\u007f]/.test(value);
const instant = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const pending = row => row.status === 'pending' && Date.parse(row.expiresAt) > Date.now();
const denied = 'Invitations require owner access and a recent sign-in. Check your access or sign in again.';
const inviteLink = value => typeof value === 'string' && /^https:\/\/[^\s#?]+\/#invitation=[\w.~-]+$/.test(value);
const refused = error => [401, 403, 428].includes(error?.status);

function invitation(row) {
  const {invitationId, normalizedEmail, role, status, expiresAt, createdAt, version} = row;
  if (!uuid(invitationId) || !address(normalizedEmail) || !Object.hasOwn(roles, role)
    || !Object.hasOwn(statuses, status) || !instant(expiresAt) || !instant(createdAt)
    || !Number.isSafeInteger(version) || version < 1) throw new Error();
  return {invitationId, normalizedEmail, role, status, expiresAt, createdAt, version};
}

export default function WorkspaceInvitations({client, role, timeZone, locale}) {
  const [state, setState] = useState(empty);
  const session = useRef(null), destination = useRef(null);
  const hold=useLoadFocus();
  const current = token => token && session.current === token && !token.signal.aborted;
  function update(token, patch) {
    if (!current(token)) return;
    token.state = {...token.state, focus: '', ...patch};
    setState(token.state);
  }

  async function load(token, cursor = null, warning = '', focus = true) {
    if (!current(token) || token.state.busy || token.state.review || token.state.link || (cursor && token.state.cursor !== cursor)) return;
    const previous = cursor ? token.state.rows : [];
    // A warning reports an action, which always takes focus.
    const compare = focus && !warning;
    if (compare) hold.start();
    update(token, {...empty, rows: previous, busy: 'Loading invitations…'});
    try {
      const result = await client.request(path + '?limit=25' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), {signal: token.signal});
      if (!current(token)) return;
      const {invitations, nextCursor, deliveryAvailable, linkDelivery = false} = result;
      if (!Array.isArray(invitations) || invitations.length > 25 || typeof deliveryAvailable !== 'boolean'
        || typeof linkDelivery !== 'boolean'
        || !(nextCursor === null || (uuid(nextCursor) && nextCursor !== cursor && invitations.length))) throw new Error();
      const rows = previous.concat(invitations.map(invitation));
      if (new Set(rows.map(row => row.invitationId)).size !== rows.length) throw new Error();
      if (compare) focus = hold.settle();
      update(token, {rows, cursor: nextCursor, available: deliveryAvailable, linked: linkDelivery, loaded: true, busy: '',
        error: warning, focus: warning ? 'message' : !focus ? '' : cursor ? 'row-' + previous.length : 'history'});
    } catch (cause) {
      if (compare) focus = hold.settle();
      const error = signInAgain(cause) || (refused(cause) ? denied : 'Invitation history is unavailable. Refresh invitations to try again.');
      update(token, {...empty, error: warning ? warning + ' ' + error : error, focus: focus ? 'message' : ''});
    }
  }

  useEffect(() => {
    if (role !== 'owner') return;
    const controller = new AbortController();
    const token = {client, signal: controller.signal, state: empty};
    session.current = token;
    load(token, null, '', false);
    // Leaving the screen drops the only copy of a link.
    return () => {controller.abort(); token.state = empty; session.current = null;};
  }, [client, role]);
  useEffect(() => {
    const free = hold.claim();
    if (free && state.focus) destination.current?.focus();
  }, [state]);

  if (role !== 'owner') return null;
  const token = session.current;
  if (token?.client !== client || token.state !== state) return <p role="status">Loading invitations…</p>;
  const idle = () => current(token) && !token.state.busy && !token.state.review && !token.state.link && token.state.loaded;
  const {rows, available, busy, loaded, review, error, notice, cursor, link, linked, copy} = state;
  // While a link is on screen nothing else may replace it: it cannot be shown again.
  const locked = Boolean(busy || review || link);
  const focus = name => state.focus === name ? {ref: destination, tabIndex: -1} : {};
  const focusButton = name => state.focus === name ? destination : undefined;

  function change(event) {
    if (!idle() || !token.state.available) return;
    const {name, value} = event.target;
    if (name === 'email' || (name === 'role' && Object.hasOwn(roles, value)))
      update(token, {[name]: value, error: '', notice: ''});
  }
  function reviewSend(event) {
    event.preventDefault();
    if (!idle() || !token.state.available) return;
    const email = token.state.email.trim().toLowerCase();
    if (!address(email)) {
      update(token, {error: 'Enter one complete email address.', notice: '', focus: 'email'});
      return;
    }
    update(token, {review: {email, role: token.state.role}, error: '', notice: '', focus: 'review'});
  }
  function reviewRevoke(row) {
    if (!idle() || !token.state.rows.includes(row)) return;
    if (!pending(row)) return load(token, null, 'The invitation expired. Check the refreshed history.');
    update(token, {review: {row, email: row.normalizedEmail, role: row.role}, error: '', notice: '', focus: 'review'});
  }
  function cancel() {
    if (current(token) && token.state.review === review && !token.state.busy)
      update(token, {review: null, focus: review.row?.invitationId ?? 'send'});
  }
  async function confirm() {
    if (!current(token) || !review || token.state.review !== review || token.state.busy) return;
    const {row, email, role: invitedRole} = review;
    if (!row && !token.state.available) return;
    update(token, {busy: row ? 'Revoking invitation…' : 'Creating invitation…'});
    try {
      if (row && !pending(row)) throw new Error();
      const url = row ? path + '/' + row.invitationId + '/revoke' : path;
      const body = row ? {expectedVersion: row.version} : {email, role: invitedRole};
      const result = await client.request(url, {method: 'POST', body, signal: token.signal});
      if (!current(token)) return;
      const saved = invitation(result.invitation);
      if (saved.normalizedEmail !== email || saved.role !== invitedRole || (row
        ? saved.invitationId !== row.invitationId || saved.status !== 'revoked' || saved.version !== row.version + 1
        : !pending(saved) || token.state.rows.some(item => item.invitationId === saved.invitationId))) throw new Error();
      if (!row && linked && !inviteLink(result.link)) throw new Error();
      const shown = !row && linked ? {url: result.link, email} : null;
      const updated = row ? token.state.rows.map(item => item === row ? saved : item) : [saved, ...token.state.rows];
      update(token, {rows: updated, busy: '', review: null, link: shown, focus: shown ? 'link' : 'message',
        ...(!row && {email: '', role: 'viewer'}), notice: row ? 'Invitation revoked.' : 'Invitation created.'});
    } catch (cause) {
      if (!current(token)) return;
      // Refused for an old sign-in, so nothing was sent: the address and the history stay.
      if (signInAgain(cause)) return update(token, {busy: '', review: null, error: signInAgain(cause), focus: 'message'});
      if (refused(cause)) return update(token, {...empty, error: denied, focus: 'message'});
      const warning = row ? 'Revocation was not confirmed. Check the invitation status before trying again.'
        : cause?.status === 429 ? 'Invitation limit reached. Nothing was sent. Try again later.'
        : 'We couldn’t confirm this invitation. Check the history and revoke any pending invitation for this address before sending another.';
      update(token, {busy: '', review: null});
      await load(token, null, warning);
    }
  }

  async function copyLink() {
    const shown = current(token) && token.state.link;
    if (!shown) return;
    let outcome = 'Link copied.';
    try { await navigator.clipboard.writeText(shown.url); }
    catch { outcome = 'Copy failed. Select the link and copy it.'; }
    if (current(token) && token.state.link === shown) update(token, {copy: outcome});
  }
  function closeLink() {
    if (current(token) && token.state.link) update(token, {link: null, copy: '', focus: 'send'});
  }

  return <section className="workspace-invitations" aria-labelledby="invitations-title">
    <div className="invitation-heading">
      <h2 id="invitations-title">Workspace invitations</h2>
      <button type="button" disabled={locked} onClick={() => load(token)}>Refresh invitations</button>
    </div>
    {busy && <p role="status">{busy}</p>}
    {error && <p className="prod-inline-error" id="invitation-error" role="alert" {...focus('message')}>{error}</p>}
    {notice && <p className="prod-notice" role="status" {...focus('message')}>{notice}</p>}
    {loaded && !available && <p className="prod-readonly-banner" role="status">Invitation delivery is unavailable. You can still review and revoke pending invitations.</p>}
    {loaded && available && <form aria-label="Invite a member" noValidate onSubmit={reviewSend}>
      <label>Email address<input type="email" name="email" value={state.email} autoComplete="off" spellCheck={false}
        maxLength={320} required disabled={locked} onChange={change} ref={focusButton('email')}
        aria-invalid={state.focus === 'email' || undefined} aria-describedby={state.focus === 'email' ? 'invitation-error' : undefined}/></label>
      <label>Invitation role<select name="role" value={state.role} disabled={locked} onChange={change}>
        {Object.entries(roles).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select></label>
      <button type="submit" ref={focusButton('send')} disabled={locked}>Review invitation</button>
    </form>}
    {review && <div role="group" aria-labelledby="invitation-review" className="invitation-review">
      <h3 id="invitation-review" {...focus('review')}>{review.row ? 'Revoke this invitation?' : 'Review invitation'}</h3>
      <p><strong>{review.email}</strong> · {roles[review.role]}</p>
      <p id="invitation-impact">{review.row ? 'The recipient will no longer be able to use this invitation.'
        : linked ? 'You get a link to send to this person yourself. They join this workspace with the selected role when they accept.'
          : 'The recipient can join this workspace with the selected role when they accept.'}</p>
      <div className="invitation-actions">
        <button type="button" disabled={Boolean(busy)} onClick={cancel}>{review.row ? 'Cancel revocation' : 'Cancel invitation'}</button>
        <button type="button" disabled={Boolean(busy)} onClick={confirm} aria-describedby="invitation-impact">{review.row ? 'Confirm revocation' : linked ? 'Create link' : 'Send invitation'}</button>
      </div>
    </div>}
    {link && <div role="group" aria-labelledby="invitation-link-title" className="invitation-review">
      <h3 id="invitation-link-title" {...focus('link')}>Invitation link for {link.email}</h3>
      <p id="invitation-link-limit">Anyone who has this link can use it, so send it only to that person. It works once and ends after 72 hours. It is not shown again after you close this.</p>
      <label>Invitation link<input name="invitation-link" readOnly value={link.url} autoComplete="off" spellCheck={false}
        aria-describedby="invitation-link-limit" onFocus={event => event.target.select()}/></label>
      <p role="status">{copy}</p>
      <div className="invitation-actions">
        <button type="button" onClick={closeLink}>Close link</button>
        <button type="button" onClick={copyLink}>Copy link</button>
      </div>
    </div>}
    {loaded && <h3 {...focus('history')}>Invitation history</h3>}
    {loaded && !rows.length && <p role="status">No invitations yet.</p>}
    {rows.length > 0 && <ul aria-label="Invitation history">
      {rows.map((entry, index) => {
        const active = pending(entry);
        const status = !active && entry.status === 'pending' ? 'expired' : entry.status;
        const at = active || status === 'expired' ? entry.expiresAt : entry.createdAt;
        return <li key={entry.invitationId} {...focus('row-' + index)}>
          <div id={'invitation-' + index}>
            <strong>{entry.normalizedEmail}</strong> · {roles[entry.role]}
            <p>{statuses[status]} · {active ? 'Expires' : status === 'expired' ? 'Expired on' : 'Created'} <time dateTime={at}>{zonedTime(at, timeZone, locale)}</time></p>
          </div>
          {active && <button type="button" disabled={locked} ref={focusButton(entry.invitationId)}
            aria-describedby={'invitation-' + index} onClick={() => reviewRevoke(entry)}>Revoke invitation</button>}
        </li>;
      })}
    </ul>}
    {cursor && <button type="button" disabled={locked} onClick={() => load(token, cursor)}>Load more invitations</button>}
  </section>;
}
