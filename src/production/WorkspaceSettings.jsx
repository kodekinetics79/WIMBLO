import {signInAgain} from '../../shared/signInAgain.js';
import React, {useEffect, useRef, useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {DEFAULT_ORGANIZATION_TYPE, MAX_TERM_LENGTH, ORGANIZATION_TYPES, TERMS, isTerm, resolveTerms, sameWording} from '../../shared/organizationWording.js';
import {useWording} from './wording.jsx';
import './WorkspaceSystem.css';

const fields = [
  ['brandingName', 'Workspace name', 'Shown in the sidebar. The organization name stays the same.', 200],
  ['locale', 'Locale', 'Sets the format of report dates and amounts. Use a language tag such as en-US.', 64],
  ['defaultCurrency', 'Default currency', 'Use a three-letter currency code. Existing transactions keep their original currency.', 3],
  ['displayTimezone', 'Display time zone', 'Use a named time zone such as America/Toronto. Dates and times are typed and shown in this zone.', 64],
];
const suggestions = {
  locale: ['en-US', 'en-GB', 'en-CA', 'fr-CA', 'es-ES', 'fr-FR', 'de-DE', 'en-AU'],
  defaultCurrency: Intl.supportedValuesOf?.('currency') ?? ['USD', 'CAD', 'GBP', 'EUR', 'AUD'],
  displayTimezone: ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])],
};

const forms = [['singular', 'one'], ['plural', 'several']];
const typedTerm = (draft, key, form) => draft?.wording?.[key]?.[form] ?? '';
const labelFor = name => {
  const field = fields.find(([key]) => key === name);
  if (field) return field[1];
  if (name === 'organizationType') return 'Organization type';
  const [, key, form] = name.split('.');
  return `${TERMS[key]} (${Object.fromEntries(forms)[form]})`;
};
const idFor = name => 'workspace-' + name.replaceAll('.', '-');
const changed = (values, saved) => fields.some(([name]) => values[name] !== saved[name])
  || values.organizationType !== saved.organizationType || !sameWording(values.wording, saved.wording);

function validate(draft) {
  const errors = {};
  const values = Object.fromEntries(fields.map(([name]) => [name, typeof draft?.[name] === 'string' ? draft[name].trim() : '']));
  if (!values.brandingName || values.brandingName.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(values.brandingName))
    errors.brandingName = 'Enter a workspace name of 1 to 200 characters without line breaks or control characters.';
  if (!/^[a-zA-Z]{3}$/.test(values.defaultCurrency)) errors.defaultCurrency = 'Enter a three-letter currency code, such as CAD.';
  values.defaultCurrency = values.defaultCurrency.toUpperCase();
  try {
    if (values.locale.length > 64 || !Intl.DateTimeFormat.supportedLocalesOf([values.locale], {localeMatcher: 'lookup'}).length) throw new RangeError();
    values.locale = Intl.getCanonicalLocales(values.locale)[0];
  } catch { errors.locale = 'Enter a supported locale, such as en-CA.'; }
  try {
    if (values.displayTimezone.length > 64 || /^[+-]/.test(values.displayTimezone)) throw new RangeError();
    new Intl.DateTimeFormat('en', {timeZone: values.displayTimezone});
  } catch { errors.displayTimezone = 'Enter a named time zone, such as Europe/London or UTC.'; }
  values.organizationType = draft?.organizationType ?? DEFAULT_ORGANIZATION_TYPE;
  if (!Object.hasOwn(ORGANIZATION_TYPES, values.organizationType)) errors.organizationType = 'Choose an organization type.';
  values.wording = {};
  for (const key of Object.keys(TERMS)) {
    const pair = forms.map(([form]) => String(typedTerm(draft, key, form)).trim());
    if (!pair.some(Boolean)) continue;
    forms.forEach(([form], index) => {
      const value = pair[index];
      if (!isTerm(value))
        errors[`wording.${key}.${form}`] = `Enter both words, or leave both empty. Each needs a letter or number, up to ${MAX_TERM_LENGTH} characters, with no hidden characters.`;
    });
    values.wording[key] = {singular: pair[0], plural: pair[1]};
  }
  return {errors, values};
}

function verified(response) {
  const saved = response?.settings;
  // Settings written before types and words existed read as a charity with preset words.
  const {errors, values} = validate(saved);
  if (!Number.isSafeInteger(saved?.version) || saved.version < 1 || Object.keys(errors).length) throw new Error();
  return {...values, version: saved.version};
}

const denied = 'This action requires administrator or owner access and a recent sign-in. Check your access or sign in again.';
export default function WorkspaceSettings({client, writable = false, onApplied}) {
  const [read, setRead] = useState(0);
  const [state, setState] = useState({status: 'loading'});
  const scope = useRef(null), message = useRef(null), form = useRef(null);
  const hold=useLoadFocus();
  const {apply} = useWording();
  const {status, draft, errors = {}, error} = state;
  const saving = status === 'saving', blocked = status === 'reload';

  useEffect(() => {
    const controller = new AbortController();
    const token = {controller, saving: false};
    scope.current = token;
    hold.start();
    setState({status: 'loading'});
    async function load() {
      try {
        const result = await client.request('/crm/settings', {signal: controller.signal});
        if (controller.signal.aborted) return;
        const saved = verified(result);
        hold.settle();
        setState({status: 'ready', draft: saved, saved});
        onApplied?.(saved);
        apply(saved);
      } catch (cause) {
        if (controller.signal.aborted) return;
        hold.settle();
        setState({status: 'failed', error: signInAgain(cause) || (cause?.status === 403 ? denied : 'We couldn’t load workspace settings.')});
      }
    }
    load();
    return () => {controller.abort(); scope.current = null;};
  }, [client, writable, read, onApplied, apply]);

  useEffect(() => {
    if (!hold.claim()) return;
    if (error || status === 'saved' || status === 'invalid') message.current?.focus();
    else if (read && status === 'ready') form.current?.querySelector('input')?.focus();
  }, [status, error, read]);

  function change(event) {
    if (!writable || saving || blocked) return;
    const {name, value} = event.target;
    const [group, key, part] = name.split('.');
    const next = group === 'wording' ? {...draft, wording: {...draft.wording, [key]: {...draft.wording[key], [part]: value}}} : {...draft, [name]: value};
    setState({...state, draft: next, status: 'editing', error: '', errors: {...errors, [name]: ''}});
  }

  function usePresetWords(event) {
    event.preventDefault();
    if (!writable || saving || blocked) return;
    setState({...state, draft: {...draft, wording: {}}, status: 'editing', error: '', errors: {}});
  }

  async function save(event) {
    event.preventDefault();
    const token = scope.current;
    if (!writable || !draft || !token || token.saving || saving || blocked) return;
    const {errors, values} = validate(draft);
    if (Object.keys(errors).length) {
      setState({...state, status: 'invalid', errors, error: ''});
      return;
    }
    const expectedVersion = state.saved.version;
    token.saving = true;
    setState({...state, status: 'saving', errors: {}, error: ''});
    try {
      const response = await client.request('/crm/settings', {
        method: 'PUT', signal: token.controller.signal, body: {expectedVersion, ...values},
      });
      if (scope.current !== token) return;
      const saved = verified(response);
      if (saved.version !== expectedVersion + Number(changed(values, state.saved)) || changed(values, saved)) throw new Error();
      setState({status: 'saved', draft: saved, saved});
      onApplied?.(saved);
      apply(saved);
    } catch (cause) {
      if (scope.current !== token) return;
      const status = cause?.status;
      const error = status === 409 ? 'Workspace settings changed since you opened this page.'
        : signInAgain(cause) ? signInAgain(cause)
        : status === 403 || status === 401 ? denied
        : status === 400 ? 'The settings weren’t accepted. Check the name, locale, currency, time zone and words.'
        : 'We couldn’t confirm whether the changes were saved.';
      setState({...state, status: status === 400 || signInAgain(cause) ? 'rejected' : 'reload', error});
    } finally { token.saving = false; }
  }

  const preview = status === 'loading' || status === 'failed' ? null : resolveTerms(draft.organizationType, draft.wording);
  const invalid = status === 'invalid' ? Object.entries(errors).filter(([, text]) => text) : [];
  return <section className="workspace-settings" aria-labelledby="workspace-settings-title">
    <header className="prod-page-head"><div><h1 id="workspace-settings-title">Workspace settings</h1></div></header>
    {status === 'loading' ? <p role="status">Loading workspace settings…</p> :
      status === 'failed' ? <>
        <p className="prod-inline-error" tabIndex={-1} ref={message} role="alert">{error}</p>
        <button type="button" onClick={() => setRead(read + 1)}>Try again</button>
      </> :
      <form ref={form} aria-label="Workspace settings" onSubmit={save} noValidate>
        {!writable && <p className="prod-readonly-banner">Settings are read-only while this workspace is restricted.</p>}
        <div className="settings-fields">
          {fields.map(([name, label, hint, maxLength]) => {
            const id = 'workspace-' + name;
            return <div key={name}>
              <label htmlFor={id}>{label}</label>
              <input id={id} name={name} value={draft[name]} maxLength={maxLength}
                list={suggestions[name] ? id + '-choices' : undefined}
                readOnly={!writable || blocked || saving} onChange={change}
                aria-invalid={errors[name] ? 'true' : undefined}
                aria-describedby={id + '-hint' + (errors[name] ? ' ' + id + '-error' : '')}/>
              {suggestions[name] && <datalist id={id + '-choices'}>
                {suggestions[name].map(option => <option value={option} key={option}/>)}
              </datalist>}
              <p id={id + '-hint'}>{hint}</p>
              {errors[name] && <p id={id + '-error'} role="alert">{errors[name]}</p>}
            </div>;
          })}
        </div>
        <h2 id="workspace-words-title">Organization type and words</h2>
        <p>Changing the organization type changes words only. It never turns modules on or off or changes your data. Receipts keep their approved wording.</p>
        <div className="settings-fields">
          <div>
            <label htmlFor="workspace-organizationType">Organization type</label>
            <div className="fr-field"><select id="workspace-organizationType" name="organizationType" value={draft.organizationType}
              disabled={!writable || blocked || saving} onChange={change}>
              {Object.entries(ORGANIZATION_TYPES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select></div>
          </div>
          <div>
            <p id="workspace-preview-title">Words your team will see</p>
            <ul aria-labelledby="workspace-preview-title">
              {Object.keys(TERMS).map(key => <li key={key}>{`${TERMS[key]}: ${preview[key].singular} / ${preview[key].plural}`}</li>)}
            </ul>
          </div>
        </div>
        <p id="workspace-terms-hint">Rename a term by entering both words. Leave both empty to use the preset shown as a placeholder.</p>
        <div className="settings-fields">
          {Object.keys(TERMS).flatMap(key => forms.map(([part]) => {
            const name = `wording.${key}.${part}`, id = idFor(name);
            return <div key={name}>
              <label htmlFor={id}>{labelFor(name)}</label>
              <input id={id} name={name} value={typedTerm(draft, key, part)} maxLength={MAX_TERM_LENGTH * 2} autoComplete="off"
                placeholder={resolveTerms(draft.organizationType)[key][part]}
                readOnly={!writable || blocked || saving} onChange={change}
                aria-invalid={errors[name] ? 'true' : undefined}
                aria-describedby={'workspace-terms-hint' + (errors[name] ? ' ' + id + '-error' : '')}/>
              {errors[name] && <p id={id + '-error'} role="alert">{errors[name]}</p>}
            </div>;
          }))}
        </div>
        {writable && !blocked && <p><button type="button" disabled={saving} onClick={usePresetWords}>Use preset words</button></p>}
        {invalid.length > 0 && <div className="prod-inline-error" ref={message} tabIndex={-1} role="alert">
          <p>Fix these fields, then save again.</p>
          <ul>{invalid.map(([name, text]) => <li key={name}><a href={'#' + idFor(name)} onClick={event => {event.preventDefault(); document.getElementById(idFor(name))?.focus();}}>{labelFor(name)}</a>: {text}</li>)}</ul>
        </div>}
        {error && <p className="prod-inline-error" ref={message} tabIndex={-1} role="alert">
          {error}{blocked && ' Reloading shows the latest saved settings and discards the edits above.'}
        </p>}
        {status === 'saved' && <p className="prod-notice" role="status" ref={message} tabIndex={-1}>Workspace settings saved.</p>}
        {writable && (blocked ? <button key="reload" type="button" onClick={event => {
          event.preventDefault();
          setRead(read + 1);
        }}>Reload saved settings</button>
          : <button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button>)}
      </form>}
  </section>;
}
