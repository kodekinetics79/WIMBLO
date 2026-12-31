import React, {useEffect, useRef, useState} from 'react';
import PartyAvatar from './PartyAvatar.jsx';
import {useLoadFocus} from './loadFocus.js';
import {signInAgain} from '../../shared/signInAgain.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {zonedTime} from './workspaceTime.js';
import AiFind from './AiFind.jsx';
import './DirectoryWorkspace.css';

const PAGE = 50;
const base = '/crm/directory';
const emptyFilters = {type: '', search: '', tag: '', list: ''};
const initial = {
  filters: emptyFilters, applied: {}, offset: 0, page: 'loading', rows: [], hasMore: false,
  viewStatus: 'loading', views: [], viewName: '', removing: null,
  selected: [], operation: 'add', field: 'tags', value: '', review: null,
  busy: '', error: '', notice: '', focus: '',
};
const id = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const version = value => Number.isSafeInteger(value) && value > 0;
const text = (value, limit = 80) => typeof value === 'string' && value.trim().length > 0
  && value.length <= limit && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const label = value => text(value) && !value.includes(',');
const labels = values => Array.isArray(values) && values.length <= 50 && values.every(label);
const validRow = row => id(row?.partyId) && version(row.version) && (row.profileVersion === 0 || version(row.profileVersion))
  && ['active', 'inactive'].includes(row.status) && ['person', 'organization'].includes(row.partyType)
  && text(row.displayName, 200) && labels(row.tags) && labels(row.lists);
const validFilters = filters => filters && typeof filters === 'object' && !Array.isArray(filters)
  && Object.entries(filters).every(([name, value]) => name === 'type' ? ['person', 'organization'].includes(value)
    : name === 'search' ? text(value, 200) : ['tag', 'list'].includes(name) && label(value));
const validView = view => id(view?.viewId) && version(view.version) && text(view.name) && validFilters(view.filters);
const compact = filters => Object.fromEntries(Object.entries(filters)
  .map(([name, value]) => [name, value.trim()]).filter(([, value]) => value));
const sameFilters = (a, b) => Object.keys(emptyFilters).every(name => a[name] === b[name]);
const validCounts = (result, size) => result?.selectedCount === size
  && [result.changedCount, result.unchangedCount].every(value => Number.isSafeInteger(value) && value >= 0)
  && result.changedCount + result.unchangedCount === size;
const forbidden = error => [401, 403, 428].includes(error?.status);

export default function DirectoryWorkspace({client, role, membership, writable = false, openRecord, timeZone, locale}) {
  const {terms} = useWording();
  const [state, setState] = useState(initial);
  const session = useRef(null), destination = useRef(null);
  const hold=useLoadFocus();
  const canSave = writable && ['owner', 'admin', 'staff', 'viewer'].includes(role);
  const managerBulk = role === 'staff' && membership?.role === role && membership.status === 'active' && membership.coreProfile === 'manager' && membership.coreBulk === true;
  const canBulk = writable && (['owner', 'admin'].includes(role) || managerBulk);
  const current = token => token && session.current === token && !token.signal.aborted;
  function update(token, patch) {
    if (!current(token)) return;
    token.state = {...token.state, focus: '', ...patch};
    setState(token.state);
  }
  const token = session.current;
  const editable = () => current(token) && !token.state.busy && !token.state.review
    && !token.state.removing && token.state.page !== 'loading';
  const fail = (error, patch = {}) => update(token, {busy: '', error, notice: '', focus: 'error', ...patch});

  async function fetchRows(scope, filters, offset = 0, notice = '', focus = 'results') {
    // A notice reports a save, which always takes focus.
    if (!notice) hold.start();
    update(scope, {filters: {...emptyFilters, ...filters}, applied: filters, offset, page: 'loading', selected: [],
      rows: [], hasMore: false, busy: '', error: '', notice, review: null});
    try {
      const query = new URLSearchParams({...filters, limit: PAGE, offset});
      const result = await client.request(base + '?' + query, {signal: scope.signal});
      const {parties, hasMore} = result;
      if (!Array.isArray(parties) || parties.length > PAGE || !parties.every(validRow)
        || new Set(parties.map(row => row.partyId)).size !== parties.length || typeof hasMore !== 'boolean'
        || (hasMore && !parties.length)) throw new Error();
      if (!current(scope)) return;
      update(scope, {page: 'ready', rows: parties, hasMore, focus: notice || hold.settle() ? focus : ''});
    } catch (cause) {
      if (!current(scope)) return;
      update(scope, {page: 'failed', focus: notice || hold.settle() ? 'error' : '', error: signInAgain(cause) || (forbidden(cause)
        ? 'You no longer have access to these results.' : 'We couldn’t load the directory. Reload the results to try again.')});
    }
  }

  async function fetchViews(scope) {
    update(scope, {viewStatus: 'loading', views: []});
    try {
      const {views} = await client.request(base + '/views', {signal: scope.signal});
      if (!Array.isArray(views) || views.length > 50 || !views.every(validView)
        || new Set(views.map(view => view.viewId)).size !== views.length) throw new Error();
      update(scope, {viewStatus: 'ready', views});
    } catch { update(scope, {viewStatus: 'failed'}); }
  }

  useEffect(() => {
    const controller = new AbortController();
    const scope = {state: initial, signal: controller.signal};
    session.current = scope;
    fetchRows(scope, {}, 0, '', '');
    fetchViews(scope);
    return () => {session.current = null; controller.abort();};
  }, [client, role, writable, canBulk, membership?.membershipId]);
  useEffect(() => {
    const free = hold.claim();
    if (free && state.focus) destination.current?.focus();
  }, [state]);
  const focus = name => state.focus === name ? {ref: destination, tabIndex: -1} : {};

  function edit(event) {
    if (!editable()) return;
    const {name, value} = event.target;
    const patch = Object.hasOwn(emptyFilters, name)
      ? {filters: {...token.state.filters, [name]: value}, selected: []} : {[name]: value};
    update(token, {error: '', notice: '', ...patch});
  }

  function apply(event) {
    event.preventDefault();
    if (!editable()) return;
    const filters = compact(token.state.filters);
    if (!validFilters(filters)) return fail('Use one tag and one list name, each up to 80 characters without commas. Search names can be up to 200 characters.');
    return fetchRows(token, filters);
  }

  async function saveView(event) {
    event.preventDefault();
    if (!editable() || !canSave || token.state.viewStatus !== 'ready') return;
    const name = token.state.viewName.trim(), filters = compact(token.state.filters);
    if (!text(name)) return fail('Enter a view name of 1 to 80 characters.');
    if (!validFilters(filters)) return fail('Check the filters. Enter one tag and one list name without commas.');
    update(token, {busy: 'Saving view…', error: '', notice: ''});
    try {
      const {view} = await client.request(base + '/views', {method: 'POST', body: {name, filters}, signal: token.signal});
      if (!current(token)) return;
      if (!validView(view) || view.name !== name || !sameFilters(filters, view.filters)
        || token.state.views.some(row => row.viewId === view.viewId)) throw new Error();
      update(token, {busy: '', views: [view, ...token.state.views], viewName: '', notice: 'Private view saved.', focus: 'notice'});
    } catch (cause) {
      if (!current(token)) return;
      // Refused for an old sign-in: nothing was saved, so there is nothing to check.
      if (signInAgain(cause)) return fail(signInAgain(cause));
      fail(cause?.status === 409 ? 'This view could not be saved. Check for a duplicate name or the 50-view limit.'
        : 'We couldn’t confirm the save. Check your private views before trying again.');
      await fetchViews(token);
    }
  }

  async function removeView(view) {
    if (!current(token) || !canSave || token.state.busy || token.state.removing !== view) return;
    update(token, {busy: 'Removing view…', error: '', notice: ''});
    try {
      const result = await client.request(base + '/views/' + view.viewId + '/remove', {
        method: 'POST', body: {expectedVersion: view.version}, signal: token.signal,
      });
      if (result?.removed !== true) throw new Error();
      update(token, {busy: '', views: token.state.views.filter(row => row !== view), removing: null,
        notice: 'Private view removed.', focus: 'notice'});
    } catch (cause) {
      if (!current(token)) return;
      if (signInAgain(cause)) return fail(signInAgain(cause));
      fail('Removal could not be confirmed. Check the refreshed list of private views.', {removing: null});
      await fetchViews(token);
    }
  }

  function select(row, checked) {
    if (!editable() || !canBulk || !token.state.rows.includes(row) || row.status !== 'active') return;
    const selected = token.state.selected.filter(item => item !== row);
    if (checked) selected.push(row);
    update(token, {selected, notice: '', error: ''});
  }
  function invalidate(error) {
    fail(error, {review: null, page: 'failed', selected: [], rows: [], hasMore: false});
  }
  async function previewBulk(event) {
    event.preventDefault();
    if (!editable() || !canBulk) return;
    const {operation, field, value, selected} = token.state;
    if (!['add', 'remove'].includes(operation) || !['tags', 'lists'].includes(field)) return fail('Choose an action and a tag or list.');
    if (!selected.length) return fail('Select at least one active relationship.');
    if (!label(value.trim())) return fail('Enter one tag or list name of 1 to 80 characters without commas.');
    const selection = selected.map(({partyId, version, profileVersion}) => ({partyId, version, profileVersion}));
    const body = {operation, field, value: value.trim(), selection};
    update(token, {busy: 'Checking selected relationships…', error: '', notice: ''});
    try {
      const {preview} = await client.request(base + '/bulk/preview', {method: 'POST', body, signal: token.signal});
      if (!current(token)) return;
      if (!validCounts(preview, selection.length) || !text(preview.token, 256)
        || !(Date.parse(preview.expiresAt) > Date.now())) throw new Error();
      if (!preview.changedCount) {
        update(token, {busy: '', notice: 'No changes needed. All selected relationships already match.', focus: 'notice'});
        return;
      }
      update(token, {busy: '', review: {preview, body}, focus: 'review'});
    } catch (cause) {
      if (signInAgain(cause)) return fail(signInAgain(cause));
      if (forbidden(cause)) return invalidate('Check your access and sign in again before previewing changes.');
      if (cause?.status === 409 || cause?.status === 404)
        return invalidate('The records or your access changed. Reload the results and review a new selection.');
      fail('We couldn’t preview these changes. Check the selection and try again.');
    }
  }
  async function confirmBulk(review) {
    if (!current(token) || !canBulk || !review || token.state.review !== review || token.state.busy) return;
    const {preview, body} = review;
    if (Date.parse(preview.expiresAt) <= Date.now()) return fail('The review expired. Preview your changes again.', {review: null});
    update(token, {busy: 'Saving changes…'});
    try {
      const result = await client.request(base + '/bulk/confirm', {method: 'POST', body: {...body, token: preview.token}, signal: token.signal});
      if (!current(token)) return;
      if (!validCounts(result, body.selection.length) || result.changedCount !== preview.changedCount) throw new Error();
      await fetchRows(token, token.state.applied, 0,
        'Changes saved. ' + result.changedCount + ' changed, ' + result.unchangedCount + ' unchanged.', 'notice');
    } catch (cause) {
      if (signInAgain(cause)) return fail(signInAgain(cause));
      if (forbidden(cause)) return invalidate('Check your access and sign in again. Reload the results before trying again.');
      invalidate(cause?.status === 409 ? 'The review expired or the records changed. Reload the results and preview again.'
        : 'We couldn’t confirm the changes. Reload the results and check the records before trying again.');
    }
  }

  const {filters, views, rows, busy, selected, review, removing, offset} = state;
  const nameKey = row => row.displayName.trim().toLowerCase().normalize('NFC');
  const names = new Map();
  for (const row of rows) names.set(nameKey(row), (names.get(nameKey(row)) || 0) + 1);
  const rowLabel = row => names.get(nameKey(row)) > 1 ? row.displayName + ' · ' + row.partyId : row.displayName;
  const dirty = !sameFilters(compact(filters), state.applied);
  const locked = Boolean(busy || review || removing || state.page === 'loading');
  const showBulk = canBulk && !dirty && state.page === 'ready' && rows.some(row => row.status === 'active');
  return <section className="directory-workspace" aria-labelledby="directory-title">
    <header className="prod-page-head directory-head">
      <div>
        <h1 id="directory-title">Lists &amp; views</h1>
        <p>Filter {lower(terms.person.plural)} and {lower(terms.organization.plural)}, keep private views of those filters, and change tags or lists for a whole page at once.</p>
      </div>
    </header>
    <AiFind client={client} disabled={locked} onApply={filters => editable() && fetchRows(token, filters)}
      labels={{type: 'Relationship type', search: 'Name', tag: 'Tag', list: 'List', person: terms.person.singular, organization: terms.organization.singular}}/>
    <form aria-label="Directory filters" onSubmit={apply}>
      <fieldset disabled={locked}>
        <legend className="sr-only">Filter relationships</legend>
        <div className="directory-filters">
          <label>Relationship type<select name="type" value={filters.type} onChange={edit}>
            <option value="">All types</option><option value="person">{terms.person.singular}</option><option value="organization">{terms.organization.singular}</option>
          </select></label>
          <label>Search by name<input name="search" type="search" maxLength={200} value={filters.search} onChange={edit}/></label>
          <label>Tag<input name="tag" maxLength={80} value={filters.tag} onChange={edit}/></label>
          <label>List<input name="list" maxLength={80} value={filters.list} onChange={edit}/></label>
        </div>
        <div className="directory-actions directory-filter-actions">
          <button type="submit">Apply filters</button>
          <button type="button" className="directory-quiet" onClick={() => editable() && fetchRows(token, {})}>Clear filters</button>
        </div>
      </fieldset>
    </form>
    <section className="directory-views" aria-labelledby="directory-views-title">
      <h2 id="directory-views-title" {...focus('views')}>Private views</h2>
      <p className="directory-hint">Only you can open these views. A view saves the filters above and shows current matches when you open it.</p>
      {state.viewStatus === 'loading' ? <p role="status" className="directory-hint">Loading private views…</p> :
        state.viewStatus === 'failed' ? <>
          <p role="alert">Private views are unavailable.</p>
          <button type="button" disabled={locked} onClick={() => fetchViews(token)}>Retry private views</button>
        </> : <>
          {canSave && views.length < 50 && <form aria-label="Save private view" className="directory-actions" onSubmit={saveView}>
            <label>View name<input name="viewName" value={state.viewName} disabled={locked} maxLength={80} onChange={edit}/></label>
            <button type="submit" disabled={locked}>Save view</button>
          </form>}
          {views.length === 50 && <p className="directory-hint">You have 50 private views. Remove one to save another.</p>}
          {views.length ? <ul aria-label="Private views">{views.map(view => <li key={view.viewId}>
            <button type="button" disabled={locked} aria-label={'Open ' + view.name} onClick={() => editable() && fetchRows(token, view.filters)}>{view.name}</button>
            {canSave && <button type="button" className="directory-quiet" disabled={locked} aria-label={'Remove ' + view.name}
              onClick={() => editable() && update(token, {removing: view, focus: 'remove', error: '', notice: ''})}>Remove</button>}
          </li>)}</ul> : <p className="directory-hint">{canSave ? 'No private views yet. Set the filters above, name the view and save it.' : 'No private views yet.'}</p>}
        </>}
      {removing && <div className="directory-review">
        <h3 {...focus('remove')}>Remove “{removing.name}”?</h3>
        <p>This removes the saved view. Relationships, tags and lists stay unchanged.</p>
        <div className="directory-actions">
          <button type="button" disabled={Boolean(busy)} onClick={() => update(token, {removing: null, focus: 'views'})}>Cancel removal</button>
          <button type="button" disabled={Boolean(busy)} onClick={() => removeView(removing)}>Confirm removal</button>
        </div>
      </div>}
    </section>
    {state.error && <p className="prod-inline-error" role="alert" {...focus('error')}>{state.error}</p>}
    {state.notice && <p className="prod-notice" role="status" {...focus('notice')}>{state.notice}</p>}
    {busy && <p role="status">{busy}</p>}
    {state.page === 'loading' ? <div role="status"><span className="sr-only">Loading relationships…</span>
        <div className="directory-skeleton" aria-hidden="true">{[0, 1, 2, 3].map(row => <div key={row}><span/><span/><span/></div>)}</div></div> :
      state.page === 'failed' ? <button type="button" disabled={locked} onClick={() => fetchRows(token, state.applied)}>Reload results</button> :
      dirty ? <p role="status">Apply the filters to see matching relationships.</p> :
      <div className="directory-layout">
        <section aria-labelledby="directory-results">
          <div className="directory-actions directory-results-head">
            <h2 id="directory-results" {...focus('results')}>Relationships</h2>
            <span role="status">Page {offset / PAGE + 1} · {rows.length} {rows.length === 1 ? 'match' : 'matches'}</span>
          </div>
          {showBulk && <p className="directory-hint">Selections apply to this page only. <a href="#directory-bulk">Go to bulk changes</a></p>}
          {rows.length ? <ul className="directory-rows" aria-label="Matching relationships">
            {rows.map(row => <li key={row.partyId}>
              <div className="directory-row-name">
                <PartyAvatar party={row}/>
                <div className="directory-row-id">
                  <div className="directory-row-title">
                    {canBulk && row.status === 'active' && <label>
                      <input type="checkbox" aria-label={'Select ' + rowLabel(row)} checked={selected.includes(row)} disabled={locked}
                        onChange={event => select(row, event.target.checked)}/>
                    </label>}
                    <button type="button" className="directory-name" aria-label={'Open ' + rowLabel(row)} disabled={locked}
                      onClick={() => openRecord(row.partyId)}><strong>{rowLabel(row)}</strong></button>
                  </div>
                  <span>{row.partyType === 'person' ? terms.person.singular : terms.organization.singular}{row.status === 'inactive' && ' · Inactive'}</span>
                </div>
              </div>
              <dl>
                <div><dt>Tags</dt><dd>{row.tags.join(', ') || 'None'}</dd></div>
                <div><dt>Lists</dt><dd>{row.lists.join(', ') || 'None'}</dd></div>
              </dl>
            </li>)}
          </ul> : <p role="status" className="directory-hint">No relationships match these filters. Clear the filters, or try a different name, tag or list.</p>}
          <div className="directory-actions">
            {offset > 0 && <button type="button" disabled={locked} onClick={() => editable() && fetchRows(token, state.applied, offset - PAGE)}>Previous page</button>}
            {state.hasMore && <button type="button" disabled={locked} onClick={() => editable() && fetchRows(token, state.applied, offset + PAGE)}>Next page</button>}
          </div>
        </section>
        {showBulk && <section className="directory-bulk" aria-labelledby="directory-bulk">
          <h2 id="directory-bulk" tabIndex={-1}>Bulk changes</h2>
          {!review ? <form aria-label="Bulk changes" onSubmit={previewBulk}>
            <p role="status">{selected.length} selected</p>
            <fieldset disabled={locked}>
              <legend className="sr-only">Change one tag or list</legend>
              <label>Action<select name="operation" value={state.operation} onChange={edit}>
                <option value="add">Add</option><option value="remove">Remove</option>
              </select></label>
              <label>Field<select name="field" value={state.field} onChange={edit}>
                <option value="tags">Tag</option><option value="lists">List</option>
              </select></label>
              <label>Tag or list name<input name="value" value={state.value} onChange={edit} maxLength={80}/></label>
              <button type="submit" disabled={!selected.length} {...focus('preview')}>Preview changes</button>
            </fieldset>
          </form> : <div className="directory-review">
            <h3 {...focus('review')}>Review changes</h3>
            <p>{review.body.operation === 'add' ? 'Add' : 'Remove'} {review.body.field === 'tags' ? 'tag' : 'list membership'} “{review.body.value}”</p>
            <p>{review.preview.selectedCount} selected · {review.preview.changedCount} will change · {review.preview.unchangedCount} unchanged</p>
            <ul aria-label="Selected relationships">{selected.map(row => <li key={row.partyId}>{rowLabel(row)}</li>)}</ul>
            <p>Review expires at <time dateTime={review.preview.expiresAt}>{zonedTime(review.preview.expiresAt, timeZone, locale)}</time>.</p>
            <div className="directory-actions">
              <button type="button" disabled={Boolean(busy)} onClick={() => update(token, {review: null, focus: 'preview'})}>Cancel review</button>
              <button type="button" disabled={Boolean(busy)} onClick={() => confirmBulk(review)}>Confirm changes</button>
            </div>
          </div>}
        </section>}
      </div>}
  </section>;
}
