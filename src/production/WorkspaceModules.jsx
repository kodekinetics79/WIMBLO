import React, {useEffect, useRef, useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {signInAgain} from '../../shared/signInAgain.js';
import './WorkspaceModules.css';
import './WorkspaceSystem.css';

// Plain descriptions only. Names, states, dependencies and allowed actions come from the server.
const ABOUT = {
  core: 'People, organizations, work history, reports and workspace settings.',
  sales: 'Leads, opportunities, pipelines and quote drafts.',
  marketing: 'Email permissions, audiences, templates and campaign runs.',
  service: 'Support cases, queues and deadlines.',
  events: 'Events, registrations, check-in and follow-up.',
  membership: 'Membership plans, terms, renewals and dues records.',
  fundraising: 'Gifts, pledges, campaigns and receipts.',
  grants: 'Grant applications, awards, milestones and evidence.',
  volunteer: 'Volunteer opportunities, shifts and hours.',
  payments: 'Payment intents and settlement records.',
  intelligence: 'Priority suggestions from your own tasks and records.',
};
const TESTING = {
  payments: 'For testing only: no money moves.',
  marketing: 'For testing only: no email is sent.',
};
const STATES = {disabled: 'Off', enabled: 'On', suspended: 'Paused', retiring: 'Retiring'};
const AFTER = {enable: 'on', suspend: 'paused', retire: 'retiring', disable: 'off'};
const CONFIRM = {enable: 'Turn on module', suspend: 'Pause module', retire: 'Start retiring', disable: 'Turn off module'};
const verb = (action, state) => action === 'enable' ? {suspended: 'Resume', retiring: 'Turn back on'}[state] ?? 'Turn on'
  : {suspend: 'Pause', retire: 'Retire', disable: 'Turn off'}[action];
const history = 'Your reason is kept permanently in the change history.';
// Say only what still works. Every module but Intelligence has report datasets; Intelligence leaves the menu when not on.
const EXPORTS = new Set(['core', 'sales', 'marketing', 'service', 'events', 'membership', 'fundraising', 'grants', 'volunteer', 'payments']);
const STOPS = {events: 'Helper check-in', membership: 'Member self-service', volunteer: 'Volunteer self-service'};
// Where only part of a paused module's records can be exported: the sentence for the panel and for the card.
const PARTLY = {marketing: ['campaigns only from Reports & data', 'Only campaigns can be exported.'],
  volunteer: ['sign-ups from Reports & data, but not hours while it is paused', 'Sign-ups can be exported, hours cannot.']};
// These leave the menu while Core is not on; Sales, Fundraising and Grants stay readable.
const NEEDS_CORE_ON = new Set(['service', 'events', 'membership', 'marketing', 'payments', 'volunteer']);
const note = ({code, state}, coreOff) => { if (state !== 'suspended' && state !== 'retiring') return null;
  if (code === 'intelligence') return state === 'suspended' ? 'Hidden from the menu until resumed.' : 'Hidden from the menu.';
  const off = STOPS[code] ? ` ${STOPS[code]} is off.` : '';
  if (coreOff && NEEDS_CORE_ON.has(code)) return `Hidden from the menu until ${coreOff} is on. ${PARTLY[code]?.[1] ?? 'Records can still be exported.'}${off}`;
  if (state === 'retiring') return (code === 'core' ? 'Read-only. Turn it back on to make changes.' : 'Read-only until it is turned off.') + off;
  if (PARTLY[code]) return `Records can be viewed, not added or changed. ${PARTLY[code][1]}${off}`;
  return `Records can be viewed${EXPORTS.has(code) ? ' and exported' : ''}, not added or changed.${off}`; };
function effect(action, {code, name}) {
  const stops = STOPS[code] ? ` ${STOPS[code]} stops.` : '';
  const text = {
    enable: () => `${name} appears in the menu for people whose role allows it.`,
    suspend: () => code === 'intelligence' ? `${name} leaves the menu and its suggestions cannot be opened until you resume it.`
      : `People whose role allows it can view ${name} records but cannot add or change them until you resume it.`
        + (EXPORTS.has(code) ? ` Owners and administrators can still export ${PARTLY[code]?.[0] ?? 'them from Reports & data'}.` : '')
        + stops,
    retire: () => (code === 'intelligence' ? `${name} leaves the menu, ready to be turned off.` : `${name} becomes read-only, ready to be turned off.`)
      + ` Records are kept and you can turn it back on.${stops}`,
    disable: () => `${name} leaves the menu and its records cannot be opened until it is turned on again. Records are kept. `
      + 'Background work that comes due while the module is off, such as reminders or acknowledgements, is not sent. Jobs due after it is turned on again still run.',
  }[action]();
  return `${text} ${history}`;
}

const denied = 'Changing modules needs owner or administrator access and a recent sign-in. Check your access or sign in again.';
const validList = items => Array.isArray(items) && items.every(item => typeof item?.code === 'string' && typeof item.name === 'string'
  && Object.hasOwn(STATES, item.state) && Number.isSafeInteger(item.version) && Array.isArray(item.dependencies) && Array.isArray(item.actions));

function failure(cause) {
  if (signInAgain(cause)) return signInAgain(cause);
  if (cause?.status === 401 || cause?.status === 403) return denied;
  if (cause?.code === 'CONFLICT_REFUSED') return cause.message;
  if (cause?.status === 409) return 'Modules changed since you opened this page.';
  return 'We couldn’t confirm whether the change was saved.';
}

export default function WorkspaceModules({client, onChanged}) {
  const [state, setState] = useState({status: 'loading'});
  const scope = useRef(null), message = useRef(null), reason = useRef(null);
  const hold=useLoadFocus();
  const {status, modules = [], open, errors = {}, error, notice, saving, stale, focus} = state;

  async function load(token, after = {}) {
    try {
      // After a save the menu must follow even if this screen has been left, so that read is not tied to it.
      const result = await client.request('/modules', after.notice ? {} : {signal: token.signal});
      if (token.signal.aborted && !after.notice) return;
      if (!validList(result?.modules)) throw new Error();
      // A notice reports a save, which always takes focus.
      if (!token.signal.aborted) {
        const free = !after.focus || after.notice || hold.settle();
        setState({status: 'ready', modules: result.modules, ...after, focus: free ? after.focus : null});
      }
      onChanged?.(result.modules);
    } catch (cause) {
      if (token.signal.aborted) return;
      const free = after.focus && (after.notice || hold.settle());
      setState({status: 'failed', focus: free ? {to: 'message'} : null,
        error: signInAgain(cause) || ([401, 403].includes(cause?.status) ? denied
          : (after.notice ? 'The change was saved. ' : '') + 'We couldn’t load modules.')});
    }
  }
  function start(after) {
    scope.current?.abort();
    scope.current = new AbortController();
    if (after?.focus) hold.start();
    setState({status: 'loading'});
    load(scope.current, after);
  }
  const retry = () => start({focus: {to: 'workspace-modules-title'}});
  useEffect(() => {
    start();
    return () => scope.current?.abort();
  }, [client]);
  useEffect(() => {
    const free = hold.claim();
    if (!free || !focus) return;
    if (focus.to === 'message') message.current?.focus();
    else if (focus.to === 'reason') reason.current?.focus();
    else document.getElementById(focus.to)?.focus();
  }, [focus]);

  const names = new Map(modules.map(item => [item.code, item.name]));
  const stateOf = code => modules.find(item => item.code === code)?.state;
  const coreOff = modules.find(item => item.code === 'core' && item.state !== 'enabled')?.name;
  const id = (item, action) => `module-${item.code}-${action}`;

  function choose(item, action) {
    if (saving || stale) return;
    setState({status, modules, open: {code: item.code, action, reason: '', dependencyReview: false, exportReview: false}, focus: {to: 'reason'}});
  }
  function cancel() {
    if (saving) return;
    setState({status, modules, focus: {to: `module-${open.code}-${open.action}`}});
  }
  function change(event) {
    const {name, value, checked} = event.target;
    setState({...state, focus: null, open: {...open, [name]: name === 'reason' ? value : checked}, errors: {...errors, [name]: ''}});
  }
  async function save(event) {
    event.preventDefault();
    const token = scope.current, item = modules.find(row => row.code === open?.code);
    if (!item || saving || stale) return;
    const text = open.reason.trim(), found = {};
    if (text.length < 3 || text.length > 500) found.reason = 'Enter a reason between 3 and 500 characters.';
    if (open.action === 'retire' && !open.dependencyReview) found.dependencyReview = 'Confirm you have checked what relies on this module.';
    if (open.action === 'retire' && !open.exportReview) found.exportReview = 'Confirm you have exported or noted the records you need.';
    if (Object.keys(found).length) return setState({...state, errors: found, error: '', focus: {to: 'message'}});
    setState({status, modules, open, saving: true});
    try {
      // Not abortable: leaving the screen must not lose the result.
      await client.request(`/modules/${item.code}/${open.action}`, {method: 'POST', body: {
        version: item.version, reason: text, ...(open.action === 'retire' ? {dependencyReview: true, exportReview: true} : {}),
      }});
    } catch (cause) {
      if (token.signal.aborted) return;
      if (cause?.status === 400) return setState({status, modules, open, error: 'The change wasn’t accepted. Check the reason.', focus: {to: 'message'}});
      return setState({status, modules, stale: true, error: failure(cause), focus: {to: 'message'}});
    }
    await load(token, {notice: `${item.name} is ${AFTER[open.action]}.`, focus: {to: 'message'}});
  }

  function panel(item) {
    const found = Object.entries(errors).filter(([, text]) => text);
    const field = name => ({id: `module-field-${name}`, name, onChange: change, disabled: saving,
      'aria-invalid': errors[name] ? 'true' : undefined, 'aria-describedby': errors[name] ? `module-error-${name}` : undefined});
    return <form className="module-panel" aria-label={`${verb(open.action, item.state)} ${item.name}`} onSubmit={save} noValidate>
      <p>{effect(open.action, item)}</p>
      {TESTING[item.code] && <p>{TESTING[item.code]}</p>}
      <label htmlFor="module-field-reason">Reason for this change</label>
      <input {...field('reason')} ref={reason} value={open.reason} maxLength={500} autoComplete="off"/>
      {open.action === 'retire' && [['dependencyReview', 'I have checked that nothing my team does still relies on this module.'],
        ['exportReview', 'I have exported or noted the records we need to keep at hand.']].map(([name, label]) =>
        <label className="module-check" key={name}><input {...field(name)} type="checkbox" checked={open[name]}/>{label}</label>)}
      {(found.length > 0 || error) && <div className="prod-inline-error" role="alert" tabIndex={-1} ref={message}>
        {error && <p>{error}</p>}
        {found.length > 0 && <ul>{found.map(([name, text]) => <li key={name} id={`module-error-${name}`}><a href={`#module-field-${name}`} onClick={event => {
          event.preventDefault(); document.getElementById(`module-field-${name}`)?.focus();
        }}>{text}</a></li>)}</ul>}
      </div>}
      <div className="module-actions">
        <button type="submit" disabled={saving}>{saving ? 'Saving…' : CONFIRM[open.action]}</button>
        <button type="button" disabled={saving} onClick={cancel}>Cancel</button>
      </div>
    </form>;
  }

  return <section className="workspace-modules" aria-labelledby="workspace-modules-title">
    <h2 id="workspace-modules-title" tabIndex={-1}>Modules</h2>
    <p>Choose which areas this workspace uses. Each change needs a recent sign-in.</p>
    {status === 'loading' ? <p role="status">Loading modules…</p> : status === 'failed' ? <>
      <p className="prod-inline-error" role="alert" tabIndex={-1} ref={message}>{error}</p>
      <button type="button" onClick={retry}>Try again</button>
    </> : modules.length === 0 ? <p>No modules are available.</p> : <>
      {notice && <p className="prod-notice" role="status" tabIndex={-1} ref={message}>{notice}</p>}
      {stale && <div className="prod-inline-error" role="alert" tabIndex={-1} ref={message}>
        <p>{error}</p>
        <button type="button" onClick={retry}>Reload modules</button>
      </div>}
      <ul>{modules.map(item => {
        const missing = item.dependencies.filter(code => stateOf(code) !== 'enabled').map(code => names.get(code) ?? code);
        const dependants = modules.filter(other => other.state === 'enabled' && other.dependencies.includes(item.code)).map(other => other.name);
        return <li key={item.code}>
          <div className="module-heading"><h3>{item.name}</h3><strong>{STATES[item.state]}</strong></div>
          <p>{ABOUT[item.code]}</p>
          {TESTING[item.code] && <p className="module-testing">{TESTING[item.code]}</p>}
          {note(item, coreOff) && <p>{note(item, coreOff)}</p>}
          <p>{item.dependencies.length ? `Needs: ${item.dependencies.map(code => names.get(code) ?? code).join(', ')}`
            : 'Needs nothing else. Other modules need it, so it cannot be retired or turned off.'}</p>
          {item.state === 'enabled' && dependants.length > 0 && <p>To pause {item.name}, first pause or turn off: {dependants.join(', ')}.</p>}
          {item.implementationStatus !== 'available' ? <p>Not available yet.</p>
            : missing.length > 0 && item.state !== 'enabled' && <p>Turn on {missing.join(', ')} first.</p>}
          {!stale && item.actions.length > 0 && <div className="module-actions">
            {item.actions.map(action => <button type="button" key={action} id={id(item, action)} disabled={saving}
              aria-label={`${verb(action, item.state)} ${item.name}`} aria-expanded={open?.code === item.code && open.action === action}
              onClick={() => choose(item, action)}>{verb(action, item.state)}</button>)}
          </div>}
          {!stale && open?.code === item.code && panel(item)}
        </li>;
      })}</ul>
    </>}
  </section>;
}
