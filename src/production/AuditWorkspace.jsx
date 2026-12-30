import React, {useEffect, useRef, useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {signInAgain} from '../../shared/signInAgain.js';
import {zonedTime} from './workspaceTime.js';
import OperatorActions from './OperatorActions.jsx';
import './AuditWorkspace.css';

const names = new Map([
  ['sales.pipeline.updated', 'Sales pipeline updated'],
  ['pipeline', 'Sales pipeline'],
  ['sales.product.created', 'Catalog item created'],
  ['sales.product.updated', 'Catalog item updated'],
  ['sales_product', 'Catalog item'],
  ['sales.quote_draft.created', 'Quote draft saved'],
  ['sales_quote_draft', 'Quote draft'],
  ['export.report.generated', 'Report exported'],
  ['crm.connection.enable_notices', 'Change notices enabled'],
  ['crm.connection.disable_notices', 'Change notices disabled'],
  ['access.workspace.settings_updated', 'Workspace settings updated'],
  ['access.party.created', 'Relationship created'],
  ['access.party.updated', 'Relationship updated'],
  ['access.module.enabled', 'Module enabled'],
  ['party.merge.committed', 'Relationships merged'],
  ['crm_document_policy_changed', 'Document policy changed'],
  ['crm_document', 'Document'],
  ['party', 'Relationship'],
  ['crm.field.created', 'Custom field created'],
  ['crm.profile.updated', 'Relationship profile updated'],
  ['crm_field', 'Custom field'],
  ['crm.directory.view_saved', 'Private view saved'],
  ['crm.directory.view_removed', 'Private view removed'],
  ['crm.directory.bulk_applied', 'Bulk changes applied'],
  ['directory_view', 'Saved view'],
  ['directory_bulk', 'Relationship directory'],
]);
function label(code) {
  const words = code.replace(/[._:-]+/g, ' ');
  return names.get(code) ?? words.charAt(0).toUpperCase() + words.slice(1);
}

const validCode = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._:-]{0,199}$/i.test(value);
function readPage(result, cursors) {
  const {events, hasMore, nextCursor} = result;
  if (!Array.isArray(events) || events.length > 25 || typeof hasMore !== 'boolean'
    || (hasMore ? !events.length || typeof nextCursor !== 'string' || !/^[\w.-]{1,64}$/.test(nextCursor)
      || cursors.includes(nextCursor) : nextCursor !== null)) throw new Error('Invalid audit page');
  const ids = new Set();
  const rows = events.map(({auditId, occurredAt, action, targetType}) => {
    if (typeof auditId !== 'string' || !/^[1-9]\d{0,18}$/.test(auditId) || ids.has(auditId)
      || typeof occurredAt !== 'string' || new Date(occurredAt).toISOString() !== occurredAt
      || !validCode(action) || !validCode(targetType)) throw new Error('Invalid audit event');
    ids.add(auditId);
    return {auditId, occurredAt, action, targetType};
  });
  return {rows, nextCursor};
}

function problem(status) {
  if (status === 401) return 'Your session expired. Sign in again to view the audit log.';
  if (status === 403) return 'Only owners and administrators can view this log. If you have access, sign out and sign in again.';
  return 'We couldn’t load this page of the audit log. Try again or refresh to see the latest events.';
}

export default function AuditWorkspace({client, timeZone, locale}) {
  const [request, setRequest] = useState({client, cursors: []});
  const [result, setResult] = useState(null);
  const destination = useRef(null);
  const hold=useLoadFocus();
  const page = request.client === client && result?.request === request ? result : null;
  const {cursors} = request;
  const load = next => {hold.start(); setRequest({client, cursors: next, focus: true});};

  useEffect(() => {
    if (request.client !== client) {
      setRequest({client, cursors: []});
      return;
    }
    const controller = new AbortController();
    const {signal} = controller;
    async function fetchPage() {
      try {
        const response = await client.listAuditEvents({cursor: request.cursors.at(-1), signal});
        if (signal.aborted) return;
        hold.settle();
        setResult({request, ...readPage(response, request.cursors)});
      } catch (error) {
        if (signal.aborted) return;
        hold.settle();
        setResult({request, error: signInAgain(error) || problem(error?.status), denied: [401, 403].includes(error?.status)});
      }
    }
    fetchPage();
    return () => controller.abort();
  }, [client, request]);

  useEffect(() => {
    const free = hold.claim();
    if (free && page?.request.focus) destination.current?.focus();
  }, [page]);

  return <section className="audit-workspace" aria-labelledby="audit-title">
    <header className="prod-page-head audit-head">
      <div>
        <h1 id="audit-title">Audit log</h1>
        <p>Recent activity for this organization, newest first. Record details are hidden.</p>
      </div>
      {!page?.denied && <button type="button" disabled={!page} onClick={() => load([])}>Refresh</button>}
    </header>
    {!page ? <div role="status"><span className="sr-only">Loading audit events…</span>
      <div className="audit-skeleton" aria-hidden="true">{[0, 1, 2, 3, 4].map(row => <div key={row}><span/><span/><span/></div>)}</div></div> : page.error ?
      <div className="prod-inline-error">
        <p ref={destination} tabIndex={-1} role="alert">{page.error}</p>
        {!page.denied && <button type="button" onClick={() => load(cursors)}>Try again</button>}
      </div> : !page.rows.length ?
        <div className="audit-empty">
          <p ref={destination} tabIndex={-1} role="status">{cursors.length ? 'No older events.' : 'No audit events yet.'}</p>
          {!cursors.length && <p className="audit-empty-hint">Changes to relationships, settings, exports and sales setup are recorded here as they happen.</p>}
          {cursors.length > 0 && <button type="button" onClick={() => load(cursors.slice(0, -1))}>Newer events</button>}
        </div> :
        <>
          <div className="audit-summary">
            <h2 ref={destination} tabIndex={-1}>Page {cursors.length + 1}</h2>
            <span role="status">{page.rows.length} {page.rows.length === 1 ? 'event' : 'events'} on this page</span>
          </div>
          <ol aria-label="Audit events" role="list">
            {page.rows.map(({auditId, occurredAt, action, targetType}) =>
              <li key={auditId}>
                <time dateTime={occurredAt}>{zonedTime(occurredAt, timeZone, locale, 'medium')}</time>
                <strong>{label(action)}</strong>
                <span><span className="sr-only">Record type </span>{label(targetType)}</span>
              </li>)}
          </ol>
          {(cursors.length > 0 || page.nextCursor) && <div className="audit-pages" role="group" aria-label="Audit pages">
            {cursors.length > 0 && <button type="button" onClick={() => load(cursors.slice(0, -1))}>Newer events</button>}
            {page.nextCursor && <button type="button" onClick={() => load([...cursors, page.nextCursor])}>Older events</button>}
          </div>}
        </>}
    <OperatorActions client={client} timeZone={timeZone} locale={locale} refresh={request}/>
  </section>;
}
