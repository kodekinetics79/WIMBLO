import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as dates from '../src/production/taskDateTime.js';
import {transformSync} from 'esbuild';
import React from 'react';
import {openForms} from './person-forms-test-support.js';
import {renderToStaticMarkup} from 'react-dom/server';

const previousZone = process.env.TZ;
process.env.TZ = 'America/New_York';
after(() => {if (previousZone === undefined) delete process.env.TZ; else process.env.TZ = previousZone;});
const source = transformSync(readFileSync(new URL('../src/production/RelationshipWorkspace.jsx', import.meta.url), 'utf8'), {loader: 'jsx', format: 'cjs'}).code;
const party = {partyId: '20000000-0000-4000-8000-000000000001', displayName: 'Saved person', partyType: 'person', status: 'active', version: 1};
const owner = '10000000-0000-4000-8000-000000000001', other = '10000000-0000-4000-8000-000000000002';
const members = [{identityId: owner, displayName: 'Current owner', role: 'owner'}, {identityId: other, displayName: 'Current staff', role: 'staff'}];
const subject = {subjectId: party.partyId, ownerIdentityId: owner, version: 1};
const deferred = () => {let resolve, reject; const promise = new Promise((yes, no) => {resolve = yes; reject = no;}); return {promise, resolve, reject};};
const denied = status => Object.assign(new Error(`Request refused (${status})`), {status});
const receipt = body => ({task: {...body, taskId: body.taskId ?? '60000000-0000-4000-8000-000000000001', subjectId: party.partyId, status: 'open', version: 1}});
function api(handler) {const calls = []; return {calls, async request(path, options = {}) {calls.push({path, ...options}); return handler ? handler(path, options) : receipt(options.body);}};}

function harness(client, extra = {}) {
  let index = 0, changed = false, effects = [];
  const slots = [], deps = [], cleanups = [];
  const mock = {...React,
    useState(initial) {const i = index++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], value => {const next = typeof value === 'function' ? value(slots[i]) : value; if (!Object.is(slots[i], next)) changed = true; slots[i] = next;}];},
    useRef(initial) {return slots[index++] ??= {current: initial};},
    useEffect(fn, next) {const i = index++; if (!deps[i] || next.some((value, j) => !Object.is(value, deps[i][j]))) effects.push(() => {cleanups[i]?.(); deps[i] = next; cleanups[i] = fn();});},
  };
  const module = {exports: {}};
  new Function('require', 'module', 'exports', source)(id => id === 'react' ? mock : id === './taskDateTime.js' ? dates : {__esModule: true, default: () => null}, module, module.exports);
  const props = {client, party, initialRecord: party, initialContacts: [], initialSubject: subject, initialMembers: members, writable: true, signedInIdentityId: owner, timeZone: 'America/New_York', ...extra};
  const page = {props, unmount() {cleanups.forEach(fn => fn?.());}, render() {
    for (let pass = 0; pass < 12; pass++) {index = 0; effects = []; changed = false; const tree = module.exports.default(props); effects.forEach(fn => fn()); if (!changed) return tree;}
    throw new Error('Render did not settle');
  }};
  openForms(page.render(), 'task');
  return page;
}
function find(node, predicate) {if (!node || typeof node !== 'object') return null; if (predicate(node)) return node; for (const child of React.Children.toArray(node.props?.children)) {const found = find(child, predicate); if (found) return found;} return null;}
const form = h => find(h.render(), node => node.type === 'form' && node.props['aria-label'] === 'Create task');
const field = (h, name) => find(form(h), node => node.props?.name === name);
const button = (h, name) => find(form(h), node => node.type === 'button' && React.Children.toArray(node.props.children).includes(name));
const change = (h, name, value) => {const control = field(h, name); assert.ok(control, `Missing creation field ${name}`); control.props.onChange({target: {name, value}});};
const submit = h => form(h).props.onSubmit({preventDefault() {}});
const reopen = h => {assert.equal(form(h), null, 'the next task form starts closed'); openForms(h.render(), 'task');};
const html = h => renderToStaticMarkup(h.render());
async function draft(h) {change(h, 'taskTitle', '  Follow up  '); change(h, 'taskDetails', '  Confirm next steps.  '); change(h, 'taskOwner', other); change(h, 'taskDueAt', '2027-07-15T09:30:25.123'); change(h, 'taskReminderAt', '2027-07-14T10:15');}

test('creation adds labelled details and local times without replacing the other record actions', () => {
  const h = harness(api()), markup = html(h);
  for (const name of ['taskTitle', 'taskOwner', 'taskDetails', 'taskDueAt', 'taskReminderAt']) assert.ok(field(h, name), name);
  assert.equal((markup.match(/data-action="/g) ?? []).length, 6); assert.equal((markup.match(/<form /g) ?? []).length, 1, 'only the form that was asked for is on screen');
  assert.equal(field(h, 'taskDueAt').props.type, 'datetime-local'); assert.equal(field(h, 'taskReminderAt').props.step, '0.001');
  assert.match(markup, /America\/New_York/); assert.ok(markup.includes('Reminders appear in this record’s timeline.'));
});

test('creation posts strict fields with a UUID and exact ISO; resets only after a confirmed matching receipt', async () => {
  const client = api(), h = harness(client); await draft(h); await submit(h);
  const body = client.calls[0].body;
  assert.match(body.taskId, /^[a-f0-9-]{36}$/);
  assert.equal(client.calls[0].path, `/crm/subjects/${party.partyId}/tasks`); assert.equal(client.calls[0].method, 'POST');
  assert.deepEqual(body, {taskId: body.taskId, title: 'Follow up', details: 'Confirm next steps.', ownerIdentityId: other, dueAt: '2027-07-15T13:30:25.123Z', reminderAt: '2027-07-14T14:15:00.000Z'});
  assert.match(html(h), /Task created\./); reopen(h);
  for (const name of ['taskTitle', 'taskDetails', 'taskDueAt', 'taskReminderAt']) assert.equal(field(h, name).props.value, '');
  assert.equal(field(h, 'taskOwner').props.value, other);
});

test('blank optional fields become null and calendar/DST/length errors never send', async () => {
  const client = api(), h = harness(client); change(h, 'taskTitle', 'Valid title'); await submit(h);
  assert.equal(client.calls[0].body.details, null); assert.equal(client.calls[0].body.dueAt, null); assert.equal(client.calls[0].body.reminderAt, null);
  reopen(h); change(h, 'taskTitle', 'Valid title');
  for (const value of ['2027-02-30T10:00', '2027-03-14T02:30']) {change(h, 'taskDueAt', value); await submit(h); assert.equal(client.calls.length, 1); assert.match(html(h), /role="alert"/);}
  change(h, 'taskDueAt', ''); change(h, 'taskReminderAt', '2027-03-14T02:30'); await submit(h); assert.equal(client.calls.length, 1);
  change(h, 'taskReminderAt', ''); change(h, 'taskDetails', 'x'.repeat(4001)); await submit(h); assert.equal(client.calls.length, 1);
  change(h, 'taskDetails', ''); change(h, 'taskTitle', 'x'.repeat(301)); await submit(h); assert.equal(client.calls.length, 1);
});

test('a repeated wall time uses the first occurrence and says so', async () => {
  const client = api(), h = harness(client); change(h, 'taskTitle', 'Autumn'); change(h, 'taskDueAt', '2027-11-07T01:30');
  assert.match(html(h), /happens twice[^<]*first one is used/); await submit(h);
  assert.equal(client.calls[0].body.dueAt, '2027-11-07T05:30:00.000Z');
});

test('definite server refusal retains all fields; a confirmed explicit retry clears the error', async () => {
  let fail = true; const client = api((path, options) => {if (fail) throw denied(422); return receipt(options.body);}), h = harness(client);
  await draft(h); await submit(h); assert.equal(field(h, 'taskDetails').props.value, '  Confirm next steps.  '); assert.equal(field(h, 'taskDueAt').props.value, '2027-07-15T09:30:25.123');
  assert.doesNotMatch(html(h), /Task created\./); fail = false; await submit(h); assert.match(html(h), /Task created\./); assert.doesNotMatch(html(h), /Request refused/);
});

test('double submits and captured field changes cannot create twice or overwrite an in-flight draft', async () => {
  const pending = deferred(), client = api(() => pending.promise), h = harness(client); await draft(h);
  const staleChange = field(h, 'taskTitle').props.onChange, submitting = submit(h); await submit(h);
  staleChange({target: {name: 'taskTitle', value: 'Changed while pending'}});
  assert.equal(client.calls.length, 1); assert.equal(field(h, 'taskTitle').props.value, '  Follow up  ');
  pending.resolve(receipt(client.calls[0].body)); await submitting; assert.match(html(h), /Task created\./);
});

test('current member and permission checks also protect captured handlers', async () => {
  const client = api(), h = harness(client); await draft(h); const oldSubmit = form(h).props.onSubmit;
  h.props.initialMembers = [members[0]]; h.render(); await oldSubmit({preventDefault() {}});
  assert.equal(client.calls.length, 0); assert.equal(field(h, 'taskTitle').props.value, '  Follow up  ');
  change(h, 'taskOwner', owner); h.props.writable = false; h.render(); await oldSubmit({preventDefault() {}});
  assert.equal(client.calls.length, 0); assert.equal(form(h), null);
  const empty = harness(api(), {initialMembers: []}); assert.equal(button(empty, 'Create task').props.disabled, true);
});

test('ambiguous response preserves a frozen draft; explicit GET confirms creation without another POST', async () => {
  let body; const client = api((path, options) => {if (options.method === 'POST') {body = options.body; throw new Error('Connection lost');} assert.equal(path, `/crm/tasks/${body.taskId}`); return receipt(body);}), h = harness(client);
  await draft(h); await submit(h); await submit(h);
  assert.equal(client.calls.length, 1); assert.doesNotMatch(html(h), /Task created\./); assert.match(html(h), /could not confirm/i);
  await button(h, 'Check task creation').props.onClick(); assert.equal(client.calls.length, 2); assert.match(html(h), /Task created\./);
  reopen(h); assert.equal(field(h, 'taskTitle').props.value, '');
});

test('404 recovery is not proof of failure: retry is explicit, uses the same UUID/body and still cannot auto-create', async () => {
  let posts = 0; const client = api((path, options) => {if (options.method !== 'POST') throw denied(404); if (++posts === 1) throw denied(503); return receipt(options.body);}), h = harness(client);
  await draft(h); await submit(h); await button(h, 'Check task creation').props.onClick();
  assert.equal(posts, 1); assert.match(html(h), /still.*processing/i); assert.doesNotMatch(html(h), /Task created\./);
  change(h, 'taskTitle', 'Do not change the uncertain request'); await submit(h); assert.equal(posts, 1);
  await button(h, 'Retry same task creation').props.onClick();
  assert.equal(posts, 2); assert.deepEqual(client.calls[0].body, client.calls[2].body); assert.match(html(h), /Task created\./);
});

test('malformed or wrong-task receipts never clear the draft or emit success', async () => {
  for (const mutate of [() => ({}), value => ({task: {...value.task, taskId: other}}), value => ({task: {...value.task, subjectId: other}}), value => ({task: {...value.task, dueAt: null}}), value => ({task: {...value.task, version: 0}})]) {
    const client = api((path, options) => mutate(receipt(options.body))), h = harness(client); await draft(h); await submit(h);
    assert.equal(field(h, 'taskTitle').props.value, '  Follow up  '); assert.doesNotMatch(html(h), /Task created\./); assert.ok(button(h, 'Check task creation'));
  }
});

test('GET errors, mismatches and failed retries keep recovery locked to the original uncertain request', async () => {
  let getMode = 403, posts = 0; const client = api((path, options) => {if (options.method === 'POST') {posts++; throw denied(posts === 1 ? 503 : 403);} if (getMode === 'mismatch') return {task: {taskId: other}}; throw denied(getMode);}), h = harness(client);
  await draft(h); await submit(h); await button(h, 'Check task creation').props.onClick();
  assert.equal(button(h, 'Retry same task creation'), null);
  getMode = 'mismatch'; await button(h, 'Check task creation').props.onClick(); assert.equal(button(h, 'Retry same task creation'), null);
  getMode = 404; await button(h, 'Check task creation').props.onClick(); await button(h, 'Retry same task creation').props.onClick();
  await submit(h); assert.equal(posts, 2); assert.deepEqual(client.calls[0].body, client.calls.at(-1).body); assert.ok(button(h, 'Check task creation'));
});

test('party/client switches and unmount suppress late results and abort the outgoing request', async () => {
  for (const mode of ['party', 'client', 'unmount']) {
    const pending = deferred(), client = api(() => pending.promise), h = harness(client); await draft(h);
    const staleSubmit = form(h).props.onSubmit, creating = submit(h), posted = client.calls[0].body;
    if (mode === 'unmount') h.unmount(); else {
      if (mode === 'client') h.props.client = api(); else {const next = {...party, partyId: '20000000-0000-4000-8000-000000000002'}; h.props.party = next; h.props.initialRecord = next; h.props.initialSubject = {...subject, subjectId: next.partyId};}
      h.render();
    }
    assert.equal(client.calls[0].signal.aborted, true); await staleSubmit({preventDefault() {}}); assert.equal(client.calls.length, 1);
    pending.resolve(receipt(posted)); await creating;
    if (mode !== 'unmount') {reopen(h); assert.equal(field(h, 'taskTitle').props.value, ''); assert.doesNotMatch(html(h), /Task created\./);}
  }
});

test('permission revocation during a request never presents success or clears the preserved draft', async () => {
  const pending = deferred(), client = api(() => pending.promise), h = harness(client); await draft(h); const creating = submit(h);
  h.props.writable = false; h.render(); pending.resolve(receipt(client.calls[0].body)); await creating;
  assert.doesNotMatch(html(h), /Task created\./); h.props.writable = true; h.render();
  assert.equal(field(h, 'taskTitle').props.value, '  Follow up  '); assert.ok(button(h, 'Check task creation'));
});

test('a duplicate response after explicit same-ID retry is recovered by GET, not a fresh POST', async () => {
  for (const duplicateStatus of [409, 500]) {
    let body, posts = 0, gets = 0;
    const client = api((path, options) => {
      if (options.method === 'POST') {body ??= options.body; posts++; throw denied(posts === 1 ? 503 : duplicateStatus);}
      if (++gets === 1) throw denied(404);
      return receipt(body);
    }), h = harness(client);
    await draft(h); await submit(h); await button(h, 'Check task creation').props.onClick();
    await button(h, 'Retry same task creation').props.onClick();
    assert.doesNotMatch(html(h), /Task created\./); await submit(h); assert.equal(posts, 2);
    await button(h, 'Check task creation').props.onClick();
    assert.match(html(h), /Task created\./); assert.deepEqual(client.calls[0].body, client.calls[2].body);
    assert.equal(client.calls[3].path, `/crm/tasks/${body.taskId}`);
  }
});

test('late recovery GET after a client switch cannot clear the new context draft', async () => {
  const pending = deferred(); let body;
  const client = api((path, options) => {if (options.method === 'POST') {body = options.body; throw denied(503);} return pending.promise;}), h = harness(client);
  await draft(h); await submit(h); const checking = button(h, 'Check task creation').props.onClick();
  h.props.client = api(); h.render(); reopen(h); change(h, 'taskTitle', 'New context draft');
  assert.equal(client.calls[1].signal.aborted, true); pending.resolve(receipt(body)); await checking;
  assert.equal(field(h, 'taskTitle').props.value, 'New context draft'); assert.doesNotMatch(html(h), /Task created\./);
});

test('selecting a saved task never changes the independent creation owner, including pending and uncertain drafts', async () => {
  for (const state of ['draft', 'pending', 'uncertain']) {
    const pending = deferred(), saved = receipt({taskId: '60000000-0000-4000-8000-000000000009', title: 'Existing task', ownerIdentityId: owner}).task;
    const client = api((path, options) => options.method === 'POST' ? pending.promise : {task: saved});
    const h = harness(client, {initialTasks: [saved]}); await draft(h);
    const creating = state === 'draft' ? null : submit(h);
    if (state === 'uncertain') {pending.reject(new Error('Connection lost')); await creating;}
    await find(h.render(), node => node.props?.name === 'savedTask').props.onChange({target: {value: saved.taskId}});
    assert.equal(field(h, 'taskOwner').props.value, other, `${state}: selecting an existing task must preserve the creation owner`);
    assert.equal(field(h, 'taskTitle').props.value, '  Follow up  ');
    if (state !== 'draft') {
      assert.equal(client.calls[0].body.ownerIdentityId, field(h, 'taskOwner').props.value);
      assert.equal(find(form(h), node => node.type === 'fieldset').props.disabled, true);
    }
    if (state === 'pending') {pending.reject(new Error('Connection lost')); await creating;}
    h.unmount();
  }
});

test('relationship conflict reload preserves creation owner instead of adopting the saved task owner or a member fallback', async () => {
  for (const uncertain of [false, true]) {
    const saved = receipt({taskId: '60000000-0000-4000-8000-000000000009', title: 'Existing task', ownerIdentityId: owner}).task;
    const client = api((path, options) => {
      if (options.method === 'PATCH') throw denied(409);
      if (options.method === 'POST') throw new Error('Connection lost');
      if (path === `/crm/tasks/${saved.taskId}`) return {task: saved};
      if (path === `/crm/parties/${party.partyId}`) return {party};
      if (path.includes('/contacts')) return {contacts: []};
      if (path === `/crm/subjects/${party.partyId}`) return {subject};
      if (path === '/crm/members') return {members: uncertain ? [members[0]] : members};
      if (path.endsWith('/tasks?limit=50')) return {tasks: [saved]};
      if (path.endsWith('/notes?limit=50')) return {notes: []};
      throw denied(404);
    });
    const h = harness(client, {initialTasks: [saved]});
    await find(h.render(), node => node.props?.name === 'savedTask').props.onChange({target: {value: saved.taskId}});
    await draft(h); if (uncertain) await submit(h);
    openForms(h.render(), 'edit');
    await find(h.render(), node => node.type === 'form' && node.props['aria-label'] === 'Edit relationship').props.onSubmit({preventDefault() {}});
    await find(h.render(), node => node.type === 'button' && React.Children.toArray(node.props.children).includes('Reload current record')).props.onClick();
    assert.equal(field(h, 'taskOwner').props.value, other, 'Reload must retain the selected creation owner, even if membership was removed');
    assert.equal(field(h, 'taskTitle').props.value, '  Follow up  ');
    if (uncertain) {
      const posted = client.calls.find(call => call.method === 'POST').body;
      assert.equal(posted.ownerIdentityId, field(h, 'taskOwner').props.value);
      await button(h, 'Check task creation').props.onClick();
      await button(h, 'Retry same task creation').props.onClick();
      assert.equal(client.calls.filter(call => call.method === 'POST').length, 1, 'Removed member prevents retry without silently changing its owner');
      assert.match(html(h), /no longer a current member/);
    } else {
      await submit(h);
      assert.equal(client.calls.find(call => call.method === 'POST').body.ownerIdentityId, other);
    }
    h.unmount();
  }
});
