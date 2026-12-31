import {signInAgain,unconfirmedSignIn} from '../../shared/signInAgain.js';
import React, {useEffect, useRef, useState} from 'react';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {zonedTime,zoneOf} from './workspaceTime.js';

const PAGE_SIZE = 20;
const SEARCH_LIMIT = 100;
function validReason(value) {
  const reason = value.trim();
  // The API caps UTF-16 units, while PostgreSQL counts code points for the minimum.
  return reason.length <= 1000 && [...reason].length >= 10;
}
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const version = value => Number.isSafeInteger(value) && value > 0;
const instant = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const validParty = value => value && uuid(value.partyId) && ['person', 'organization'].includes(value.partyType)
  && typeof value.displayName === 'string' && value.displayName.length > 0 && value.displayName.length <= 200
  && ['active', 'inactive', 'merged'].includes(value.status) && version(value.version);
const selectable = (value, source) => validParty(value) && value.partyId !== source.partyId && value.partyType === source.partyType && value.status === 'active';
const empty = party => ({source: party, candidates: {status: 'idle', rows: [], nextOffset: null, truncated: false},
  search: {status: 'idle', rows: []}, query: '', target: null, preview: null, reason: '', confirmed: false,
  busy: '', attempt: null, receipt: null, lineage: {status: 'idle'}, earlier: {status: 'idle'}, openError: '', error: ''});
const unavailable = 'This pair cannot be merged.';
const validEarlier = row => row && uuid(row.partyId) && typeof row.displayName === 'string' && row.displayName.length > 0
  && row.displayName.length <= 200 && instant(row.mergedAt);

const factFields = type => type === 'person'
  ? [['First name', 'firstName'], ['Middle name', 'middleName'], ['Last name', 'lastName'], ['Preferred name', 'preferredName'], ['Birth date', 'birthDate']]
  : [['Legal name', 'legalName'], ['Domain', 'domain'], ['Industry', 'industry'], ['Founded on', 'foundedOn']];
const detailsOf = party => party.partyType === 'person' ? party.person : party.organization;
const fact = (party, key) => {const value = detailsOf(party)?.[key]; return typeof value === 'string' && value.length > 0 && value.length <= 500 ? value : '';};
function differences(source, target) {
  // Two spellings of one accented letter look the same on screen, so they are not a difference.
  const same = (a, b) => a.normalize('NFC') === b.normalize('NFC');
  const named = same(source.displayName, target.displayName) ? [] : [['Name', 'displayName']];
  return [...named, ...factFields(source.partyType).filter(([, key]) => !same(fact(source, key), fact(target, key)))];
}

function PartyFacts({party, label, differs}) {
  const {terms} = useWording();
  const fields = factFields(party.partyType);
  return <div style={{overflowWrap: 'anywhere'}}>
    <p>{label}: <strong>{party.displayName}</strong> · saved version {party.version}</p>
    <dl><dt>Record ID</dt><dd>{party.partyId}</dd><dt>Record type</dt><dd>{terms[party.partyType]?lower(terms[party.partyType].singular):party.partyType}</dd>
      {fields.filter(([, key]) => fact(party, key) || differs.has(key))
        .map(([name, key]) => <React.Fragment key={key}><dt>{differs.has(key) ? `${name} (differs)` : name}</dt><dd>{fact(party, key) || 'Not recorded'}</dd></React.Fragment>)}
    </dl>
  </div>;
}

function validMerge(merge, sourceId, targetId) {
  return merge && uuid(merge.mergeId) && merge.sourcePartyId === sourceId && merge.targetPartyId === targetId
    && sourceId !== targetId && version(merge.sourceVersion) && version(merge.targetVersion) && instant(merge.createdAt);
}
function validReceipt(result, attempt) {
  const {source, target} = attempt.preview;
  return result && typeof result.replayed === 'boolean' && validParty(result.source) && validParty(result.target)
    && validMerge(result.merge, source.partyId, target.partyId)
    && result.source.partyId === source.partyId && result.target.partyId === target.partyId
    && result.source.partyType === source.partyType && result.target.partyType === source.partyType
    && result.source.displayName === source.displayName && result.target.displayName === target.displayName
    && result.source.status === 'merged' && result.target.status === 'active'
    && result.source.version === result.merge.sourceVersion && result.target.version === result.merge.targetVersion
    && result.source.version === source.version + 1 && result.target.version === target.version + 1;
}

export default function RelationshipMerge({client, party, writable = false, administrator = false, onMerged, onOpenParty, timeZone, locale}) {
  const {terms} = useWording();
  const reasonHintId = React.useId();
  const [state, setState] = useState(() => empty(party));
  const reviewHeading = useRef(null), blockerList = useRef(null), previewButton = useRef(null), retryButton = useRef(null), resultMessage = useRef(null);
  const pendingFocus = useRef(null);
  useEffect(() => {
    if (state.busy || !pendingFocus.current) return;
    const target = pendingFocus.current;
    pendingFocus.current = null;
    target.current?.focus();
  }, [state]);
  const stateRef = useRef(state), scope = useRef(null), live = useRef(null), searchSequence = useRef(0);
  live.current = {client, party, writable, administrator, onMerged, onOpenParty};
  const update = changes => {stateRef.current = {...stateRef.current, ...changes}; setState(stateRef.current);};
  const current = token => token?.active && scope.current === token && live.current.client === client
    && live.current.party.partyId === party.partyId && live.current.party.version === token.version
    && live.current.party.status === token.status && live.current.writable === token.writable && live.current.administrator === token.administrator;
  const permitted = token => current(token) && live.current.writable && live.current.administrator && live.current.party.status === 'active';
  const editable = () => permitted(scope.current) && !stateRef.current.busy && !stateRef.current.attempt && !stateRef.current.receipt;
  async function request(token, path, options = {}) {
    const controller = new AbortController(); token.controllers.add(controller);
    try {return await client.request(path, {...options, signal: controller.signal});}
    finally {token.controllers.delete(controller);}
  }
  async function loadCandidates(offset = 0, token = scope.current) {
    if (!editable() || !current(token)) return;
    update({candidates: {...stateRef.current.candidates, status: 'loading'}, error: '', busy: 'suggestions'});
    try {
      const result = await request(token, `/crm/parties/${encodeURIComponent(party.partyId)}/duplicates?limit=${PAGE_SIZE}&offset=${offset}`);
      if (!permitted(token)) return;
      if (!validParty(result?.source) || result.source.partyId !== party.partyId || result.source.partyType !== party.partyType
        || !Array.isArray(result.candidates) || result.candidates.length > PAGE_SIZE || !result.candidates.every(validParty)
        || typeof result.truncated !== 'boolean' || !(result.nextOffset === null || Number.isSafeInteger(result.nextOffset) && result.nextOffset > offset)) throw new Error();
      update({source: result.source, target: null, preview: null, confirmed: false, candidates: {status: 'ready',
        rows: result.candidates.filter(row => selectable(row, result.source)), nextOffset: result.nextOffset, truncated: result.truncated}});
    } catch {if (current(token)) update({candidates: {...stateRef.current.candidates, status: 'error'}, error: 'Duplicate suggestions are unavailable. Try again.'});}
    finally {if (current(token)) update({busy: ''});}
  }
  async function loadLineage(token) {
    if (!current(token) || live.current.party.status !== 'merged') return;
    update({lineage: {status: 'loading'}});
    try {
      const result = await request(token, `/crm/parties/${encodeURIComponent(party.partyId)}/merge`);
      if (!current(token)) return;
      if (typeof result?.unresolved !== 'boolean') throw new Error();
      if (result.unresolved) {
        if (result.merge !== null || result.target !== null) throw new Error();
        update({lineage: {status: 'unresolved'}});
      } else {
        if (!validParty(result.target) || result.target.partyType !== party.partyType
          || !validMerge(result.merge, party.partyId, result.target.partyId)
          || result.target.version < result.merge.targetVersion || party.version < result.merge.sourceVersion) throw new Error();
        update({lineage: {status: 'ready', merge: result.merge, target: result.target}});
      }
    } catch {if (current(token)) update({lineage: {status: 'error'}});}
  }
  async function loadEarlier(token) {
    if (!current(token) || live.current.party.status === 'merged') return;
    // A list already on screen stays there while it is read again.
    if (stateRef.current.earlier.status !== 'ready') update({earlier: {status: 'loading'}});
    try {
      const result = await request(token, `/crm/parties/${encodeURIComponent(party.partyId)}/earlier`);
      if (!current(token)) return;
      if (!Array.isArray(result?.earlier) || !result.earlier.every(validEarlier) || typeof result.earlierMore !== 'boolean') throw new Error();
      update({earlier: {status: 'ready', rows: result.earlier, more: result.earlierMore}});
    } catch {if (current(token)) update({earlier: {status: 'error'}});}
  }
  async function openEarlier(partyId) {
    const token = scope.current;
    if (!current(token)) return;
    update({openError: ''});
    try {
      const result = await request(token, `/crm/parties/${encodeURIComponent(partyId)}`);
      if (!current(token)) return;
      if (!validParty(result?.party) || result.party.partyId !== partyId) throw new Error();
      live.current.onOpenParty?.(partyId, result.party);
    } catch {if (current(token)) update({openError: 'That record could not be opened. Try again.'});}
  }
  useEffect(() => {
    const previous = scope.current;
    const token = {active: true, client, partyId: party.partyId, version: party.version, status: party.status, writable, administrator, controllers: new Set()};
    scope.current = token; ++searchSequence.current;
    if (!previous || previous.client !== client || previous.partyId !== party.partyId) update(empty(party));
    else update({source: party, preview: null, confirmed: false, busy: '', error: stateRef.current.preview ? 'The record or your access changed. A new review is required.' : ''});
    if (party.status === 'merged') loadLineage(token);
    else {
      if (permitted(token) && !stateRef.current.attempt && !stateRef.current.receipt) loadCandidates(0, token);
      loadEarlier(token);
    }
    return () => {token.active = false; token.controllers.forEach(controller => controller.abort()); ++searchSequence.current;};
  }, [client, party.partyId, party.version, party.status, writable, administrator]);

  function change(event) {
    if (!editable()) return;
    const {name, value, checked} = event.target;
    if (name === 'query') {++searchSequence.current; update({query: value, search: {status: 'idle', rows: []}, target: null, preview: null, confirmed: false, error: ''});}
    if (name === 'targetPartyId') {
      const rows = [...stateRef.current.candidates.rows, ...stateRef.current.search.rows];
      update({target: rows.find(row => row.partyId === value && selectable(row, stateRef.current.source)) || null, preview: null, confirmed: false, error: ''});
    }
    if (name === 'reason') update({reason: value, confirmed: false, error: ''});
    if (name === 'confirmed') update({confirmed: checked === true, error: ''});
  }
  async function search() {
    if (!editable()) return;
    const term = stateRef.current.query.trim();
    if (!term || term.length > SEARCH_LIMIT) {update({error: `Enter a name of 1 to ${SEARCH_LIMIT} characters.`}); return;}
    const token = scope.current, sequence = ++searchSequence.current;
    update({search: {status: 'loading', rows: []}, target: null, preview: null, confirmed: false, error: ''});
    try {
      const result = await request(token, `/crm/parties?type=${encodeURIComponent(party.partyType)}&search=${encodeURIComponent(term)}&limit=${PAGE_SIZE}`);
      if (!permitted(token) || sequence !== searchSequence.current || stateRef.current.attempt) return;
      if (!Array.isArray(result?.parties) || result.parties.length > PAGE_SIZE || !result.parties.every(validParty)) throw new Error();
      update({search: {status: 'ready', rows: result.parties.filter(row => selectable(row, stateRef.current.source)), full: result.parties.length === PAGE_SIZE}});
    } catch {if (current(token) && sequence === searchSequence.current) update({search: {status: 'error', rows: []}, error: 'Record search is unavailable. Try again.'});}
  }
  async function previewMerge() {
    if (!editable()) return;
    const selected = stateRef.current.target, token = scope.current;
    if (!selectable(selected, stateRef.current.source)) {update({error: 'Choose an active record of the same type from the actual results.'}); return;}
    ++searchSequence.current;
    update({busy: 'preview', preview: null, confirmed: false, error: ''});
    try {
      const [sourceRead, targetRead] = await Promise.all([
        request(token, `/crm/parties/${encodeURIComponent(party.partyId)}`), request(token, `/crm/parties/${encodeURIComponent(selected.partyId)}`),
      ]);
      if (!permitted(token)) return;
      const source = sourceRead?.party, target = targetRead?.party;
      if (!validParty(source) || source.partyId !== party.partyId || source.partyType !== party.partyType || source.status !== 'active'
        || !selectable(target, source) || target.partyId !== selected.partyId) throw new Error();
      const body = {sourcePartyId: source.partyId, targetPartyId: target.partyId, sourceVersion: source.version, targetVersion: target.version};
      const result = await request(token, '/crm/merges/preview', {method: 'POST', body});
      if (!permitted(token)) return;
      if (!validParty(result?.source) || !validParty(result.target) || result.source.partyId !== source.partyId || result.target.partyId !== target.partyId
        || result.source.version !== source.version || result.target.version !== target.version || result.source.status !== 'active'
        || !selectable(result.target, result.source) || result.source.partyType !== source.partyType || typeof result.eligible !== 'boolean'
        || result.policy !== 'history-v2' || !Array.isArray(result.blockers) || result.blockers.length > PAGE_SIZE
        || !result.blockers.every(row => row && typeof row.code === 'string' && row.code.length <= 100 && typeof row.message === 'string' && row.message.length <= 1000)
        || (result.eligible ? result.blockers.length !== 0 || typeof result.reviewedToken !== 'string' || !result.reviewedToken || result.reviewedToken.length > 6000
          || !instant(result.expiresAt) || Date.parse(result.expiresAt) <= Date.now() : result.reviewedToken !== null || result.expiresAt !== null)) throw new Error();
      pendingFocus.current = result.eligible ? reviewHeading : blockerList;
      update({source: result.source, target: result.target, preview: result});
    } catch {if (current(token)) update({error: 'This pair could not be reviewed. Refresh the preview before making any merge.'});}
    finally {if (current(token)) update({busy: ''});}
  }
  async function send(attempt, recovering) {
    const token = scope.current;
    update({busy: 'commit', attempt, error: ''});
    let saved;
    try {
      const result = await request(token, '/crm/merges', {method: 'POST', body: attempt.body, headers: {'Idempotency-Key': attempt.key}});
      if (!permitted(token)) return;
      if (!validReceipt(result, attempt)) throw new Error();
      pendingFocus.current = resultMessage;
      update({receipt: result, attempt: null, preview: null, confirmed: false}); saved = result;
    } catch (error) {
      if (!current(token)) return;
      // A first request refused for an old sign-in was not sent: the reviewed pair stays, ready to commit again.
      if (!recovering && signInAgain(error)) {
        update({attempt: null, error: signInAgain(error)});
      }
      // While recovering, only a refusal the server marks as "nothing was merged" unlocks; anything else stays unconfirmed.
      else if (recovering ? error.status === 409 && error.code === 'MERGE_NOT_SAVED' : [400, 401, 403, 404, 409, 422].includes(error.status)) {
        pendingFocus.current = previewButton;
        update({attempt: null, preview: null, confirmed: false, error: error.status === 409
          ? 'The saved records or review changed. Your reason is preserved. A new review and confirmation are required.'
          : signInAgain(error)||'Merge was refused. Your reason is preserved. Check your access and request a new review.'});
      } else {
        pendingFocus.current = retryButton;
        update({error: unconfirmedSignIn(error,'The merge is still unconfirmed.')||'We could not confirm this merge. Keep this record open and check or retry the exact request. No new merge request has been created.'});
      }
    } finally {if (current(token)) update({busy: ''});}
    if (saved && permitted(token)) {
      try {live.current.onMerged?.(saved);} catch {update({error: 'Merge confirmed, but the surrounding view could not refresh. Reopen the original record.'});}
    }
  }
  async function commit() {
    if (!editable()) return;
    const {preview, reason, confirmed} = stateRef.current;
    if (!preview?.eligible || !confirmed || !validReason(reason)) {update({error: 'Review the direction, confirm it, and give a reason of 10 to 1000 characters.'}); return;}
    if (Date.parse(preview.expiresAt) <= Date.now()) {update({preview: null, confirmed: false, error: 'The preview expired. A new review is required.'}); return;}
    const attempt = {key: crypto.randomUUID(), body: Object.freeze({reviewedToken: preview.reviewedToken, reason: reason.trim()}), preview};
    await send(attempt, false);
  }
  async function recover() {
    if (!permitted(scope.current) || stateRef.current.busy || !stateRef.current.attempt) return;
    await send(stateRef.current.attempt, true);
  }
  function openSurvivor() {
    if (!current(scope.current)) return;
    const result = stateRef.current.receipt || (stateRef.current.lineage.status === 'ready' ? stateRef.current.lineage : null);
    if (result) live.current.onOpenParty?.(result.target.partyId, result.target);
  }

  const canEdit = writable && administrator && party.status === 'active';
  const locked = Boolean(state.busy || state.attempt || state.receipt);
  const options = [...new Map([...state.candidates.rows, ...state.search.rows, ...(state.target ? [state.target] : [])].map(row => [row.partyId, row])).values()];
  const displayed = state.preview || state.attempt?.preview;
  const success = state.receipt;
  const differing = displayed ? differences(displayed.source, displayed.target) : [], differs = new Set(differing.map(([, key]) => key));
  const earlier = party.status === 'merged' ? {status: 'idle'} : state.earlier;
  const earlierTitle = `Earlier records of this ${lower(terms[party.partyType]?.singular ?? 'record')}`;
  return <>
  {earlier.status === 'loading' ? <p role="status">Reading earlier records…</p> : null}
  {earlier.status === 'error' ? <div><p role="alert">Earlier records are unavailable.</p><button type="button" onClick={() => loadEarlier(scope.current)}>Retry earlier records</button></div> : null}
  {earlier.status === 'ready' && earlier.rows.length ? <section className="relationship-saved-work" aria-label={earlierTitle} style={{overflowWrap: 'anywhere'}}>
    <h3>{earlierTitle}</h3>
    <p>Links to other people and organizations, contact details, timeline entries, tasks, notes and documents from before the merge are kept there.</p>
    <ul>{earlier.rows.map(row => {
      const label = `${row.displayName} · merged ${new Date(row.mergedAt).toLocaleDateString(locale, {timeZone: zoneOf(timeZone)})}`;
      return <li key={row.partyId}>{onOpenParty ? <button type="button" data-party={row.partyId} onClick={() => openEarlier(row.partyId)}>{label}</button> : label}</li>;
    })}</ul>
    {earlier.more ? <p>Only the most recent are listed.</p> : null}
    {state.openError ? <p role="alert" className="prod-inline-error">{state.openError}</p> : null}
  </section> : null}
  <section className="relationship-saved-work" aria-label="Duplicate review and merge">
    <h3>Duplicate review</h3>
    <p>Name matches are weak suggestions, not proof that two records describe the same {lower(terms.person.singular)} or {lower(terms.organization.singular)}.</p>
    <p>Only two active records of the same type can be merged. The source, the record you merge away, becomes read-only and stays readable. Its gifts, bookings, volunteer signups, memberships, cases, grants and payments show under the survivor in their modules. Links to other people and organizations, contact details, timeline entries, tasks, notes and documents stay on the source. The survivor lists it under “{earlierTitle}”.</p>
    <p>The survivor’s own details win: blank custom fields are filled from the source, and tags and lists are combined. Name, {party.partyType === 'person' ? 'birth date' : 'legal name'} and address are not copied.</p>
    {party.status === 'merged' ? <div>
      <p ref={resultMessage} tabIndex={-1}>Retained original: <strong>{party.displayName}</strong>. This record is read-only.</p>
      {state.lineage.status === 'loading' ? <p role="status">Reading merge history…</p> : state.lineage.status === 'ready' ? <p>Survivor: <strong>{state.lineage.target.displayName}</strong>. Its gifts, bookings, volunteer signups, memberships, cases, grants and payments show under that name in their modules. {onOpenParty ? <button type="button" onClick={openSurvivor}>Open survivor</button> : null}</p>
        : state.lineage.status === 'unresolved' ? <p role="status">Merge history is unresolved. No verified survivor is available. The original record is preserved.</p>
          : <div><p role="alert">Merge history is unavailable. The original record is preserved.</p><button type="button" onClick={() => loadLineage(scope.current)}>Retry merge history</button></div>}
    </div> : !canEdit ? <p>This duplicate review is read-only. Merge requires current owner or administrator write access and an active source.</p> : <>
      <p>Source retained: <strong>{state.source.displayName}</strong> · saved version {state.source.version}</p>
      {state.candidates.status === 'loading' ? <p role="status">Loading suggestions…</p> : state.candidates.status === 'ready' && !state.candidates.rows.length ? <p>No suggested duplicates on this page. Search actual records to choose a survivor manually.</p> : null}
      {state.candidates.truncated ? <p role="status">The duplicate search stopped early. Suggestions are incomplete. Search actual records by name to find the survivor. Absence from this list does not establish that a record is unique or eligible to merge.</p> : null}
      {state.candidates.status === 'error' ? <button type="button" disabled={locked} onClick={() => loadCandidates()}>Retry suggestions</button> : null}
      {state.candidates.nextOffset !== null ? <button type="button" disabled={locked} onClick={() => loadCandidates(stateRef.current.candidates.nextOffset)}>Next suggestions</button> : null}
      <fieldset disabled={locked} style={{minInlineSize: 0, border: 0, padding: 0, display: 'grid', gap: '.75rem'}}>
        <legend>Choose the survivor</legend>
        <label>Search actual records<input name="query" value={state.query} maxLength={SEARCH_LIMIT} onChange={change}/></label>
        <button type="button" onClick={search}>Search records</button>
        {state.search.status === 'loading' ? <p role="status">Searching records…</p> : null}
        {state.search.status === 'ready' && !state.search.rows.length ? <p>No active records of the same type matched this search.</p> : null}
        {state.search.full ? <p>Showing up to 20 results. Narrow the search if the survivor is missing.</p> : null}
        <label>Survivor record<select name="targetPartyId" value={state.target?.partyId || ''} onChange={change}>
          <option value="">Choose a record explicitly</option>{options.map(row => <option key={row.partyId} value={row.partyId}>{row.displayName} · saved version {row.version} · {row.partyId}</option>)}
        </select></label>
      </fieldset>
      {!state.attempt && !success ? <button type="button" ref={previewButton} disabled={locked || !state.target} onClick={previewMerge}>Preview merge</button> : null}
      {displayed ? <div>
        <h4 ref={reviewHeading} tabIndex={-1}>Review the direction</h4>
        <p>{differing.length ? `These facts differ between the two records: ${differing.map(([name]) => name).join(', ')}.` : 'No differences in the facts shown.'}</p>
        <PartyFacts party={displayed.source} label="Source retained" differs={differs}/>
        <PartyFacts party={displayed.target} label="Survivor" differs={differs}/>
        {displayed.eligible ? <><p><strong>A merge cannot be undone.</strong> Check which record is the survivor before you confirm.</p><p>Review expires at {zonedTime(displayed.expiresAt, timeZone, locale)}.</p></>
          : <><p role="status">{unavailable} Fix what is listed below, then preview again.</p>
            <ul ref={blockerList} tabIndex={-1} aria-label="Reasons this pair cannot be merged">{displayed.blockers.map(blocker => <li key={blocker.code}>{blocker.message}</li>)}</ul></>}
      </div> : null}
      {!success && displayed?.eligible !== false ? <fieldset disabled={locked} style={{minInlineSize: 0, border: 0, padding: 0}}>
        <legend>Explain and confirm</legend>
        <label>Reason for merging<textarea name="reason" aria-describedby={reasonHintId} rows={3} minLength={10} maxLength={1000} value={state.reason} onChange={change}/></label>
        <small id={reasonHintId}>10–1,000 characters</small>
        {state.preview?.eligible ? <label><input name="confirmed" type="checkbox" checked={state.confirmed} onChange={change}/>I reviewed both records and confirm that the selected survivor should remain active and the source should become read-only.</label> : null}
      </fieldset> : null}
      {state.preview?.eligible && !state.attempt && !success ? <button type="button" disabled={locked || !state.confirmed || !validReason(state.reason)} onClick={commit}>Commit merge</button> : null}
      {state.attempt ? <div><p>Recovery reference: <code style={{overflowWrap: 'anywhere'}}>{state.attempt.key}</code>. Keep this record open; this request is retained only in this view.</p><button type="button" ref={retryButton} disabled={Boolean(state.busy)} onClick={recover}>Check or retry this merge</button></div> : null}
      {success ? <div><p ref={resultMessage} tabIndex={-1} role="status">Merge confirmed. {success.source.displayName} remains as the retained original; {success.target.displayName} is the survivor.</p>{onOpenParty ? <button type="button" onClick={openSurvivor}>Open survivor</button> : null}</div> : null}
      {state.busy ? <p role="status">{state.busy === 'commit' ? 'Confirming the merge…' : state.busy === 'preview' ? 'Reading current records and reviewing this pair…' : 'Reading suggestions…'}</p> : null}
    </>}
    {state.error ? <p role="alert" className="prod-inline-error">{state.error}</p> : null}
  </section>
  </>;
}
