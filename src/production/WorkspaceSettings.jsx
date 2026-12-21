import React, {useEffect, useRef, useState} from 'react';

const fields = [
  ['brandingName', 'Workspace name', 'Shown in the sidebar. The organization name stays the same.', 200],
  ['locale', 'Locale', 'Sets the format of report dates and amounts. Use a language tag such as en-US.', 64],
  ['defaultCurrency', 'Default currency', 'Use a three-letter currency code. Existing transactions keep their original currency.', 3],
  ['displayTimezone', 'Display time zone', 'Use a named time zone such as America/Toronto. Schedule times remain in UTC.', 64],
];
const suggestions = {
  locale: ['en-US', 'en-GB', 'en-CA', 'fr-CA', 'es-ES', 'fr-FR', 'de-DE', 'en-AU'],
  defaultCurrency: Intl.supportedValuesOf?.('currency') ?? ['USD', 'CAD', 'GBP', 'EUR', 'AUD'],
  displayTimezone: ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])],
};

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
  return {errors, values};
}

function verified(response) {
  const saved = response?.settings;
  const {errors, values} = validate(saved);
  if (!Number.isSafeInteger(saved?.version) || saved.version < 1 || Object.keys(errors).length) throw new Error();
  return {...values, version: saved.version};
}

const denied = 'This action requires administrator or owner access and a recent sign-in. Check your access or sign in again.';
export default function WorkspaceSettings({client, writable = false, onApplied}) {
  const [read, setRead] = useState(0);
  const [state, setState] = useState({status: 'loading'});
  const scope = useRef(null), message = useRef(null), form = useRef(null);
  const {status, draft, errors = {}, error} = state;
  const saving = status === 'saving', blocked = status === 'reload';

  useEffect(() => {
    const controller = new AbortController();
    const token = {controller, saving: false};
    scope.current = token;
    setState({status: 'loading'});
    async function load() {
      try {
        const result = await client.request('/crm/settings', {signal: controller.signal});
        if (controller.signal.aborted) return;
        const saved = verified(result);
        setState({status: 'ready', draft: saved, saved});
        onApplied?.(saved);
      } catch (cause) {
        if (!controller.signal.aborted) setState({status: 'failed', error: cause?.status === 403 ? denied : 'We couldn’t load workspace settings.'});
      }
    }
    load();
    return () => {controller.abort(); scope.current = null;};
  }, [client, writable, read, onApplied]);

  useEffect(() => {
    if (status === 'invalid') form.current?.querySelector('[aria-invalid="true"]')?.focus();
    else if (error || status === 'saved') message.current?.focus();
    else if (read && status === 'ready') form.current?.querySelector('input')?.focus();
  }, [status, error, read]);

  function change(event) {
    if (!writable || saving || blocked) return;
    const {name, value} = event.target;
    setState({...state, draft: {...draft, [name]: value}, status: 'editing', error: '', errors: {...errors, [name]: ''}});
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
      const changed = fields.some(([name]) => values[name] !== state.saved[name]);
      if (saved.version !== expectedVersion + Number(changed) || fields.some(([name]) => values[name] !== saved[name])) throw new Error();
      setState({status: 'saved', draft: saved, saved});
      onApplied?.(saved);
    } catch (cause) {
      if (scope.current !== token) return;
      const status = cause?.status;
      const error = status === 409 ? 'Workspace settings changed since you opened this page.'
        : status === 403 || status === 401 ? denied
        : status === 400 ? 'The settings weren’t accepted. Check the name, locale, currency and time zone.'
        : 'We couldn’t confirm whether the changes were saved.';
      setState({...state, status: status === 400 ? 'rejected' : 'reload', error});
    } finally { token.saving = false; }
  }

  return <section className="workspace-settings" aria-labelledby="workspace-settings-title">
    <h1 id="workspace-settings-title">Workspace settings</h1>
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
