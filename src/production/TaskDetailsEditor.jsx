import React, {useEffect, useId, useRef, useState} from 'react';
import {validInstant, localValue, localToIso, timeField, zoneOf, repeatOffset} from './taskDateTime.js';

const statuses = {open: 'Open', in_progress: 'In progress', completed: 'Completed', cancelled: 'Cancelled'};
const controlStyle = {width: '100%', minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', fontSize: '1rem', minHeight: 44};
const gridStyle = {display: 'grid', gap: '.75rem', minWidth: 0};
function validTask(value, id) {
  return value?.taskId === id && Number.isSafeInteger(value.version) && value.version > 0
    && typeof value.title === 'string' && value.title.trim().length > 0 && value.title.length <= 300
    && (value.details === null || (typeof value.details === 'string' && value.details.length <= 4000))
    && Object.hasOwn(statuses, value.status) && typeof value.ownerIdentityId === 'string' && value.ownerIdentityId.length > 0
    && validInstant(value.dueAt) && validInstant(value.reminderAt);
}
function draftFor(task, zone) {
  return {title: task.title ?? '', details: task.details ?? '', status: task.status, ownerIdentityId: task.ownerIdentityId,
    dueAt: localValue(task.dueAt, zone), reminderAt: localValue(task.reminderAt, zone)};
}

export default function TaskDetailsEditor(props) {
  return props.task ? <TaskDetailsForm key={props.task.taskId} {...props}/> : null;
}

function canOwnTask(task, member) {
  return member?.identityId && (!member.status || member.status === 'active')
    && (!task.requiresWriterOwner || ['owner', 'admin', 'staff'].includes(member.role));
}

function TaskDetailsForm({client, task, members = [], writable = false, timeZone, onSaved}) {
  const [zone] = useState(() => zoneOf(timeZone));
  const [model, setModel] = useState(() => ({baseline: task, origins: task, draft: draftFor(task, zone), dirty: false,
    review: null, current: null, busy: '', error: '', saved: ''}));
  const modelRef = useRef(model), scope = useRef(null), previousClient = useRef(client);
  const live = useRef(null), id = useId();
  live.current = {client, task, members, writable, onSaved};
  const availableMembers = members.filter(member => canOwnTask(task, member));
  const update = changes => {modelRef.current = {...modelRef.current, ...changes}; setModel(modelRef.current);};
  const current = token => token?.active && scope.current === token && live.current.client === client && live.current.task.taskId === task.taskId;
  const canWrite = () => current(scope.current) && live.current.writable && !modelRef.current.busy;
  const requireReview = message => update({review: 'reload', current: null, error: message, saved: ''});

  useEffect(() => {
    const token = {active: true, controller: null}; scope.current = token;
    if (previousClient.current !== client) {
      previousClient.current = client;
      update({busy: '', review: 'reload', current: null, saved: '', error: 'The connection changed. Reload the task and review your preserved draft.'});
    }
    return () => {token.active = false; token.controller?.abort();};
  }, [client]);

  useEffect(() => {
    if (!validTask(task, task.taskId)) {requireReview('The saved task could not be verified. Reload it before editing.'); return;}
    const value = modelRef.current;
    if (task.version <= value.baseline.version) return;
    if (value.dirty || value.busy || value.review) {
      requireReview('This task changed elsewhere. Your draft is preserved. Reload and review before saving.');
    } else update({baseline: task, origins: task, draft: draftFor(task, zone), saved: '', error: ''});
  }, [task]);

  function change(event) {
    if (!canWrite()) return;
    const {name, value} = event.target;
    if (!Object.hasOwn(modelRef.current.draft, name)) return;
    update({draft: {...modelRef.current.draft, [name]: value}, dirty: true, saved: '', error: ''});
  }

  async function save(event) {
    event.preventDefault();
    if (!canWrite() || modelRef.current.review) return;
    const value = modelRef.current, draft = value.draft;
    update({error: '', saved: ''});
    let body;
    try {
      if (!validTask(value.baseline, task.taskId)) throw new Error('Reload a valid saved task before editing.');
      if (live.current.task.version > value.baseline.version) {requireReview('This task changed elsewhere. Your draft is preserved. Reload and review before saving.'); return;}
      if (!draft.title.trim() || draft.title.trim().length > 300) throw new Error('Enter a task title of 1 to 300 characters.');
      if (draft.details.trim().length > 4000) throw new Error('Task details must be at most 4000 characters.');
      if (!Object.hasOwn(statuses, draft.status)) throw new Error('Choose a valid task status.');
      if (!live.current.members.some(member => member.identityId === draft.ownerIdentityId && canOwnTask(live.current.task, member))) throw new Error('Choose a current member as the task owner.');
      body = {expectedVersion: value.baseline.version, title: draft.title.trim(), details: draft.details.trim() || null,
        status: draft.status, ownerIdentityId: draft.ownerIdentityId,
        dueAt: localToIso(draft.dueAt, value.origins.dueAt, 'Due date', zone), reminderAt: localToIso(draft.reminderAt, value.origins.reminderAt, 'Reminder', zone)};
    } catch (error) {update({error: error.message}); return;}
    const token = scope.current, controller = new AbortController(); token.controller = controller;
    update({busy: 'saving'});
    let savedTask;
    try {
      const result = await client.request(`/crm/tasks/${encodeURIComponent(task.taskId)}`, {method: 'PATCH', body, signal: controller.signal});
      if (!current(token)) return;
      if (!validTask(result?.task, task.taskId) || result.task.version <= body.expectedVersion) {
        requireReview('The save response could not be verified. Your draft is preserved. Reload the current task before retrying.'); return;
      }
      if (!live.current.writable || live.current.task.version > result.task.version) {
        requireReview('The task or your access changed while saving. Reload the current task before continuing.'); return;
      }
      savedTask = result.task;
      update({baseline: savedTask, origins: savedTask, draft: draftFor(savedTask, zone), dirty: false, review: null, current: null, error: '', saved: 'Task saved.'});
    } catch (error) {
      if (!current(token)) return;
      if (error.status === 409) requireReview('This task changed elsewhere. Your draft is preserved. Reload and review before trying again.');
      else update({error: error.message || 'The task could not be saved. Your draft is preserved.'});
    } finally {
      if (current(token)) {token.controller = null; update({busy: ''});}
    }
    if (savedTask && current(token)) {
      try {await live.current.onSaved?.(savedTask);}
      catch {if (current(token)) update({error: 'The task was saved, but the surrounding list could not refresh. Reload the list to see it.'});}
    }
  }

  async function reload() {
    if (!current(scope.current) || modelRef.current.busy) return;
    const token = scope.current, controller = new AbortController(); token.controller = controller;
    update({busy: 'loading', error: '', saved: '', review: 'reload', current: null});
    try {
      const result = await client.request(`/crm/tasks/${encodeURIComponent(task.taskId)}`, {signal: controller.signal});
      if (!current(token)) return;
      if (!validTask(result?.task, task.taskId) || result.task.version < Math.max(modelRef.current.baseline.version, live.current.task.version)) throw new Error('The current task response could not be verified. Reload again before retrying.');
      update({current: result.task, review: 'review'});
    } catch (error) {if (current(token)) update({error: error.message || 'The current task could not be loaded.'});}
    finally {if (current(token)) {token.controller = null; update({busy: ''});}}
  }

  function acceptReview() {
    const value = modelRef.current;
    if (!canWrite() || value.review !== 'review' || !value.current) return;
    if (live.current.task.version > value.current.version) {requireReview('The task changed again. Reload and review the latest version.'); return;}
    update({baseline: value.current, current: null, review: null, dirty: true, error: '', saved: ''});
  }

  const saved = value => value ? localValue(value, zone) + repeatOffset(value, zone) : 'Not set';
  const due = timeField(`${id}-due-note`, model.draft.dueAt, zone, {original: model.origins.dueAt, describedBy: `${id}-zone`});
  const reminder = timeField(`${id}-reminder-note`, model.draft.reminderAt, zone, {original: model.origins.reminderAt, describedBy: `${id}-zone`});
  const currentTask = model.current;
  const ownerName = identityId => members.find(member => member.identityId === identityId)?.displayName || 'Owner is not in the current member list';
  return <section aria-label="Task details editor" style={{...gridStyle, overflowWrap: 'anywhere'}}>
    <h4>Task details</h4>
    <p data-version={model.baseline.version}>{!writable ? 'This task is read-only.' : 'Edit the selected saved task.'}</p>
    <p id={`${id}-zone`}>Dates and times use the workspace time zone: {zone}. Leave a date blank to clear it. A time skipped by a clock change is not accepted.</p>
    <p>Reminders appear in this record’s timeline.</p>
    {model.busy ? <p role="status">{model.busy === 'saving' ? 'Saving task…' : 'Loading current task…'}</p> : null}
    {model.error ? <p role="alert" className="prod-inline-error">{model.error}</p> : null}
    {model.saved ? <p role="status">{model.saved}</p> : null}
    {!availableMembers.length ? <p role="status">No current members are available for assignment.</p> : null}
    {model.review ? <div style={gridStyle}>
      <p>Your draft is preserved. Review the current task before retrying; reloading does not save changes.</p>
      <button type="button" className="prod-secondary" disabled={Boolean(model.busy)} onClick={reload}>Reload current task for review</button>
      {currentTask ? <section aria-label="Current saved task for review" style={{minWidth: 0}}>
        <h5 data-version={currentTask.version}>Latest saved task</h5>
        <dl>
          <dt>Title</dt><dd>{currentTask.title}</dd>
          <dt>Details</dt><dd style={{whiteSpace: 'pre-wrap'}}>{currentTask.details || 'No details'}</dd>
          <dt>Status</dt><dd>{statuses[currentTask.status]}</dd>
          <dt>Owner</dt><dd>{ownerName(currentTask.ownerIdentityId)}</dd>
          <dt>Due date ({zone})</dt><dd>{saved(currentTask.dueAt)}</dd>
          <dt>Reminder ({zone})</dt><dd>{saved(currentTask.reminderAt)}</dd>
        </dl>
        {writable ? <button type="button" disabled={Boolean(model.busy)} onClick={acceptReview}>I reviewed the current task</button> : null}
      </section> : null}
    </div> : null}
    <form aria-label="Edit task details" className="relationship-form" style={{minWidth: 0}} onSubmit={save}>
      <fieldset disabled={!writable || Boolean(model.busy)} style={{...gridStyle, minInlineSize: 0, margin: 0, padding: 0, border: 0}}>
        <legend>{model.review ? 'Preserved task draft' : 'Task fields'}</legend>
        <label>Task title<input style={controlStyle} name="title" required maxLength={300} value={model.draft.title} onChange={change}/></label>
        <label>Task details<textarea style={{...controlStyle, minHeight: 110, resize: 'vertical'}} name="details" maxLength={4000} rows={4} value={model.draft.details} onChange={change}/></label>
        <label>Task status<select style={controlStyle} name="status" value={model.draft.status} onChange={change}>{Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label>Task owner<select style={controlStyle} name="ownerIdentityId" required value={model.draft.ownerIdentityId} onChange={change}>
          {!availableMembers.some(member => member.identityId === model.draft.ownerIdentityId) ? <option value={model.draft.ownerIdentityId} disabled>Choose a current member</option> : null}
          {availableMembers.map(member => <option key={member.identityId} value={member.identityId}>{member.displayName} · {member.role}</option>)}
        </select></label>
        <label>Due date and time ({zone})<input style={controlStyle} name="dueAt" type="datetime-local" step="0.001" {...due.input} value={model.draft.dueAt} onChange={change}/></label>
        {due.note}
        <label>Reminder date and time ({zone})<input style={controlStyle} name="reminderAt" type="datetime-local" step="0.001" {...reminder.input} value={model.draft.reminderAt} onChange={change}/></label>
        {reminder.note}
        {writable ? <button disabled={Boolean(model.review) || !availableMembers.some(member => member.identityId === model.draft.ownerIdentityId)}>Save task details</button> : null}
      </fieldset>
    </form>
  </section>;
}
