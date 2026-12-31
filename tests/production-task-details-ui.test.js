import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import * as taskDates from '../src/production/taskDateTime.js';
import {renderToStaticMarkup} from 'react-dom/server';

const previousZone = process.env.TZ;
process.env.TZ = 'America/New_York';
after(() => {if (previousZone === undefined) delete process.env.TZ; else process.env.TZ = previousZone;});
const owner = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
const members = [{identityId: owner, displayName: 'Current staff', role: 'staff'}, {identityId: other, displayName: 'Current owner', role: 'owner'}];
const task = {taskId: '20000000-0000-4000-8000-000000000001', title: 'Saved task', details: 'Saved details', status: 'open', ownerIdentityId: owner, dueAt: '2026-12-20T15:30:25.123Z', reminderAt: '2026-12-19T14:00:00.000Z', version: 3};
const deferred = () => {let resolve, reject; const promise = new Promise((yes, no) => {resolve = yes; reject = no;}); return {promise, resolve, reject};};
const failure = (status, message = 'Request refused') => Object.assign(new Error(message), {status});
const code = transformSync(readFileSync(new URL('../src/production/TaskDetailsEditor.jsx', import.meta.url), 'utf8'), {loader: 'jsx', format: 'cjs'}).code;

// Focused handlers with state/effect cleanup and React's keyed-child lifetime.
// Browser rendering is a separate acceptance check, not simulated by this harness.
function harness(client, extra = {}) {
  let index = 0, state = [], deps = [], cleanups = [], effects = [], changed = false, key;
  const mock = {...React,
    useState(initial) {const i = index++, slots = state; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], value => {const next = typeof value === 'function' ? value(slots[i]) : value; if (!Object.is(slots[i], next)) changed = true; slots[i] = next;}];},
    useRef(initial) {return state[index++] ??= {current: initial};},
    useId() {return state[index++] ??= 'task-editor-test';},
    useEffect(fn, next) {const i = index++; if (!deps[i] || next.some((value, j) => !Object.is(value, deps[i][j]))) effects.push(() => {cleanups[i]?.(); deps[i] = next; cleanups[i] = fn();});},
  };
  const module = {exports: {}};
  new Function('require', 'module', 'exports', code)(id => {if (id === './taskDateTime.js') return taskDates; assert.equal(id, 'react'); return mock;}, module, module.exports);
  const props = {client, task: {...task}, members, writable: true, timeZone: 'America/New_York', ...extra};
  const cleanup = () => cleanups.forEach(fn => fn?.());
  return {props, unmount: cleanup, render() {
    let tree;
    for (let pass = 0; pass < 12; pass++) {
      index = 0; effects = []; changed = false;
      const wrapper = module.exports.default(props);
      if (!wrapper) return wrapper;
      assert.equal(wrapper.key, props.task.taskId, 'stateful editor must be keyed by taskId');
      if (key !== wrapper.key) {cleanup(); state = []; deps = []; cleanups = []; key = wrapper.key;}
      tree = wrapper.type(wrapper.props);
      for (const effect of effects) effect();
      if (!changed) return tree;
    }
    throw new Error('Render did not settle');
  }};
}
function find(node, predicate) {if (!node || typeof node !== 'object') return null; if (predicate(node)) return node; for (const child of React.Children.toArray(node.props?.children)) {const match = find(child, predicate); if (match) return match;} return null;}
const field = (h, name) => find(h.render(), node => node.props?.name === name);
const button = (h, label) => find(h.render(), node => node.type === 'button' && React.Children.toArray(node.props.children).includes(label));
const form = h => find(h.render(), node => node.type === 'form');
const change = (h, name, value) => field(h, name).props.onChange({target: {name, value}});
const submit = h => form(h).props.onSubmit({preventDefault() {}});
const markup = h => renderToStaticMarkup(h.render());
function api(handler) {const calls = []; return {calls, async request(path, options = {}) {calls.push({path, ...options}); return handler ? handler(path, options) : {task: {...task, ...options.body, version: (options.body?.expectedVersion ?? 3) + 1}};}};}

test('a linked follow-up can only be reassigned to an active CRM writer', async () => {
  const extra = [...members, {identityId: 'v', role: 'viewer', displayName: 'View only'}, {identityId: 'h', role: 'helper', displayName: 'Door attendant'}];
  const client = api(), h = harness(client, {members: extra, task: {...task, requiresWriterOwner: true}});
  assert.doesNotMatch(markup(h), /View only|Door attendant/);
  assert.match(markup(h), /Current owner/);
  change(h, 'ownerIdentityId', 'h');
  await submit(h);
  assert.equal(client.calls.length, 0);
  assert.match(markup(harness(api(), {members: extra})), /View only/);
});

test('saved fields, labelled controls, local zone and exact subminute dates render without fetching', () => {
  const client = api(), h = harness(client);
  assert.match(markup(h), /America\/New_York/);
  assert.match(markup(h), /data-version="3"/);
  assert.doesNotMatch(markup(h), /Saved version/);
  assert.ok(markup(h).includes('Reminders appear in this record’s timeline.'));
  for (const name of ['title', 'details', 'status', 'ownerIdentityId', 'dueAt', 'reminderAt']) assert.ok(field(h, name), name);
  assert.equal(field(h, 'dueAt').props.type, 'datetime-local');
  assert.equal(field(h, 'dueAt').props.value, '2026-12-20T10:30:25.123');
  assert.match(markup(h), /Current staff/);
  assert.equal(client.calls.length, 0);
});

test('PATCH uses exact strict fields, current member, saved version, local ISO and null clearing', async () => {
  const saved = [], client = api(), h = harness(client, {onSaved: row => saved.push(row)});
  change(h, 'title', '  Follow up  '); change(h, 'details', '  ');
  change(h, 'status', 'in_progress'); change(h, 'ownerIdentityId', other);
  change(h, 'dueAt', '2026-07-01T09:15'); change(h, 'reminderAt', '');
  await submit(h);
  assert.equal(client.calls[0].path, `/crm/tasks/${task.taskId}`);
  assert.equal(client.calls[0].method, 'PATCH');
  assert.deepEqual(client.calls[0].body, {expectedVersion: 3, title: 'Follow up', details: null, status: 'in_progress', ownerIdentityId: other, dueAt: '2026-07-01T13:15:00.000Z', reminderAt: null});
  assert.equal(saved[0].version, 4); assert.match(markup(h), /Task saved/);
  change(h, 'dueAt', ''); change(h, 'status', 'completed'); await submit(h);
  assert.equal(client.calls[1].body.expectedVersion, 4); assert.equal(client.calls[1].body.dueAt, null);
  change(h, 'status', 'cancelled'); await submit(h); assert.equal(client.calls[2].body.status, 'cancelled');
});

test('unchanged dates preserve exact ISO including the second occurrence of a repeated DST time', async () => {
  const client = api(), h = harness(client, {task: {...task, dueAt: '2026-11-01T06:30:25.123Z'}});
  change(h, 'title', 'Title only'); await submit(h);
  assert.equal(client.calls[0].body.dueAt, '2026-11-01T06:30:25.123Z');
  assert.equal(client.calls[0].body.reminderAt, task.reminderAt);
});

test('invalid dates, DST gaps and ambiguous new local times fail before sending', async () => {
  const client = api(), h = harness(client);
  for (const value of ['2026-02-30T10:00', '2026-13-01T10:00', '2026-03-08T02:30', '2026-12-01T25:00', '2026-12-01T10:00Z']) {
    change(h, 'dueAt', value); await submit(h);
    assert.match(markup(h), /role="alert"/); assert.equal(field(h, 'dueAt').props.value, value);
  }
  assert.equal(client.calls.length, 0);
});

test('a new repeated wall time uses the first occurrence and says so', async () => {
  const client = api(), h = harness(client);
  change(h, 'dueAt', '2026-11-01T01:30'); assert.match(markup(h), /happens twice[^<]*first one is used/); await submit(h);
  assert.equal(client.calls[0].body.dueAt, '2026-11-01T05:30:00.000Z');
});

test('validation and current member options block invalid writes without inventing assignees', async () => {
  const client = api(), h = harness(client);
  for (const [name, value] of [['title', ' '], ['title', 'x'.repeat(301)], ['details', 'x'.repeat(4001)], ['status', 'fake'], ['ownerIdentityId', 'not-a-member']]) {
    const previous = field(h, name).props.value; change(h, name, value); await submit(h); assert.equal(client.calls.length, 0); change(h, name, previous);
  }
  h.props.members = [members[1]]; h.render(); await submit(h);
  assert.equal(client.calls.length, 0); assert.match(markup(h), /current member/i);
  change(h, 'ownerIdentityId', other); await submit(h); assert.equal(client.calls.length, 1);
});

test('409 preserves draft and requires GET, explicit review, then a separate retry at the fresh version', async () => {
  let patches = 0;
  const fresh = {...task, title: 'Changed elsewhere', details: 'New server details', status: 'completed', version: 8};
  const client = api((path, options) => {if (options.method !== 'PATCH') return {task: fresh}; if (++patches === 1) throw failure(409); return {task: {...fresh, ...options.body, version: 9}};});
  const h = harness(client); change(h, 'title', 'My preserved draft'); change(h, 'details', 'My details');
  await submit(h); assert.match(markup(h), /draft.*preserved/i);
  await submit(h); assert.equal(patches, 1);
  await button(h, 'Reload current task for review').props.onClick();
  assert.equal(client.calls[1].path, `/crm/tasks/${task.taskId}`);
  assert.match(markup(h), /Changed elsewhere/); assert.match(markup(h), /New server details/);
  assert.equal(field(h, 'title').props.value, 'My preserved draft');
  assert.equal(field(h, 'details').props.value, 'My details');
  await submit(h); assert.equal(patches, 1);
  button(h, 'I reviewed the current task').props.onClick();
  assert.equal(patches, 1);
  await submit(h); assert.equal(client.calls.at(-1).body.expectedVersion, 8);
});

test('failed conflict reload preserves the draft and blocks retry; malformed reload never unlocks it', async () => {
  let mode = 'denied';
  const client = api((path, options) => {if (options.method === 'PATCH') throw failure(409); if (mode === 'denied') throw failure(403, 'Access denied'); return {task: {...task, taskId: 'other-task'}};});
  const h = harness(client); change(h, 'title', 'Keep me'); await submit(h);
  await button(h, 'Reload current task for review').props.onClick(); assert.match(markup(h), /Access denied/);
  mode = 'malformed'; await button(h, 'Reload current task for review').props.onClick();
  await submit(h); assert.equal(client.calls.filter(call => call.method === 'PATCH').length, 1);
  assert.equal(field(h, 'title').props.value, 'Keep me'); assert.equal(button(h, 'I reviewed the current task'), null);
});

test('denied, unavailable and malformed saves never emit success or discard the draft', async () => {
  for (const result of [failure(403, 'Access denied'), failure(503, 'Unavailable'), {}, {task: {...task, taskId: 'wrong'}}, {task}]) {
    let saved = 0;
    const client = api(() => {if (result instanceof Error) throw result; return result;}), h = harness(client, {onSaved: () => saved++});
    change(h, 'title', 'Keep draft'); await submit(h);
    assert.equal(saved, 0); assert.equal(field(h, 'title').props.value, 'Keep draft');
    assert.match(markup(h), /role="alert"/); assert.doesNotMatch(markup(h), /Task saved/);
  }
});

test('incoming props refresh pristine fields but never silently replace an edited draft or version', async () => {
  const client = api(() => ({task: {...task, title: 'Fresh title', version: 5}})), h = harness(client);
  h.render(); h.props.task = {...task, title: 'New pristine title', version: 4}; h.render();
  assert.equal(field(h, 'title').props.value, 'New pristine title');
  change(h, 'title', 'Local unsaved title'); h.props.task = {...task, title: 'Fresh title', version: 5}; h.render();
  assert.equal(field(h, 'title').props.value, 'Local unsaved title'); await submit(h); assert.equal(client.calls.length, 0);
  await button(h, 'Reload current task for review').props.onClick(); button(h, 'I reviewed the current task').props.onClick();
  assert.equal(field(h, 'title').props.value, 'Local unsaved title');
});

test('read-only and revoked permission reject even previously captured write handlers', async () => {
  const client = api(), h = harness(client); const oldSubmit = form(h).props.onSubmit;
  h.props.writable = false; h.render(); await oldSubmit({preventDefault() {}});
  assert.equal(client.calls.length, 0); assert.match(markup(h), /read-only/i);
  assert.equal(button(h, 'Save task details'), null);
});

test('double submits are bounded; selecting another task ignores old async completion and callbacks', async () => {
  const pending = deferred(), client = api(() => pending.promise), saved = [];
  const h = harness(client, {onSaved: row => saved.push(row)}), oldSubmit = form(h).props.onSubmit;
  change(h, 'title', 'Old draft'); const saving = submit(h); await submit(h); assert.equal(client.calls.length, 1);
  h.props.task = {...task, taskId: '20000000-0000-4000-8000-000000000002', title: 'Other task'}; h.render();
  await oldSubmit({preventDefault() {}}); assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].signal.aborted, true);
  pending.resolve({task: {...task, version: 4}}); await saving;
  assert.equal(saved.length, 0); assert.equal(field(h, 'title').props.value, 'Other task'); assert.doesNotMatch(markup(h), /Task saved/);
});

test('unmount and client replacement ignore late results and abort their request', async () => {
  for (const action of ['unmount', 'replace']) {
    const pending = deferred(), client = api(() => pending.promise); let saves = 0;
    const h = harness(client, {onSaved: () => saves++}); const saving = submit(h);
    if (action === 'unmount') h.unmount(); else {h.props.client = api(); h.render();}
    assert.equal(client.calls[0].signal.aborted, true);
    pending.resolve({task: {...task, version: 4}}); await saving; assert.equal(saves, 0);
  }
});

test('late conflict reload cannot replace a newly selected task', async () => {
  const pending = deferred(), client = api((path, options) => {if (options.method === 'PATCH') throw failure(409); return pending.promise;});
  const h = harness(client); await submit(h); const reloading = button(h, 'Reload current task for review').props.onClick();
  h.props.task = {...task, taskId: '20000000-0000-4000-8000-000000000002', title: 'Second task'}; h.render();
  pending.resolve({task: {...task, title: 'Late server title', version: 7}}); await reloading;
  assert.equal(field(h, 'title').props.value, 'Second task'); assert.doesNotMatch(markup(h), /Late server title/);
});
