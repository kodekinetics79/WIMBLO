import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {readdirSync, readFileSync} from 'node:fs';
import {buildSync, transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createHelperApi} from '../src/production/EventHelperApi.js';
import {createSelfApi} from '../src/production/VolunteerSelfApi.js';
import {volunteerTime} from '../src/production/VolunteerApi.js';
import {zonedStamp, zonedTime} from '../src/production/workspaceTime.js';
import {wordingModules} from './wording-test-support.js';

// Every date-and-time field is typed and shown in the workspace zone; commands still carry UTC instants.
const zone = 'Asia/Riyadh';
function load(name, react) {
  const entry = fileURLToPath(new URL(`../src/production/${name}.jsx`, import.meta.url));
  const result = buildSync({entryPoints: [entry], write: false, platform: 'node', bundle: true, format: 'cjs', loader: {'.css': 'empty'}, external: ['react']});
  const module = {exports: {}};
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(id => {assert.equal(id, 'react'); return react;}, module, module.exports);
  return module.exports;
}
function find(node, match) {
  if (Array.isArray(node)) {for (const child of node) {const found = find(child, match); if (found) return found;} return;}
  if (!React.isValidElement(node)) return;
  return match(node) ? node : find(node.props.children, match);
}
function mount(name, exportName, props, reply = () => new Promise(() => {})) {
  const state = [], calls = [], effects = [];
  let i = 0;
  const Component = load(name, {...React,
    useState(v) {const k = i++; if (!(k in state)) state[k] = typeof v === 'function' ? v() : v; return [state[k], n => {state[k] = typeof n === 'function' ? n(state[k]) : n;}];},
    useRef(v) {return state[i++] ??= {current: v};}, useEffect(fn) {effects.push(fn);}, useMemo: fn => fn(), useContext: context => context._currentValue})[exportName];
  const client = {request: async (path, options) => {calls.push({path, ...options}); return reply(path, options);}};
  const tree = () => {i = 0; effects.length = 0; return Component({client, ...props});};
  const field = key => find(tree(), node => node.props.name === key);
  return {calls, tree, field,
    html: () => renderToStaticMarkup(tree()),
    type(key, value) {const found = field(key); assert.ok(found, key); found.props.onChange({target: {name: key, value}});},
    submit: () => find(tree(), node => node.type === 'form').props.onSubmit({preventDefault() {}}),
    async start() {tree(); effects[0](); for (let n = 0; n < 5; n++) await new Promise(done => setImmediate(done));}};
}
const markup = (name, exportName, props) => renderToStaticMarkup(React.createElement(load(name, React)[exportName], {client: {}, ...props}));
const startsAt = '2027-01-02T06:00:00.000Z', endsAt = '2027-01-02T08:00:00.000Z';

test('a new event is typed in the workspace zone and sent as UTC', async () => {
  const access = {write: true, admin: true};
  const fields = {name: 'Open day', location: 'Hall', startsAt: '2027-01-02T09:00', endsAt: '2027-01-02T11:00', capacity: '10',
    ticketTypes: [{name: 'General', capacity: '10'}], ticketTypeId: undefined, person: null, reason: ''};
  const h = mount('EventsDialog', 'default', {action: 'create', access, recovery: {fields}, timeZone: zone, onClose() {}, onSaved() {}});
  h.submit();
  assert.deepEqual([h.calls[0].body.startsAt, h.calls[0].body.endsAt], [startsAt, endsAt]);
  const html = markup('EventsDialog', 'default', {action: 'create', access, timeZone: zone});
  assert.match(html, /Starts \(Asia\/Riyadh\)/); assert.match(html, /Ends \(Asia\/Riyadh\)/);
  assert.match(markup('EventsDialog', 'default', {action: 'create', access}), /Starts \(UTC\)/);
});

test('a skipped time is refused beside the event field and a repeated one is explained', () => {
  const access = {write: true, admin: true};
  const fields = {name: 'Open day', location: 'Hall', startsAt: '2027-03-14T02:30', endsAt: '2027-11-07T01:30', capacity: '10',
    ticketTypes: [{name: 'General', capacity: '10'}], person: null, reason: ''};
  const props = {action: 'create', access, recovery: {fields}, timeZone: 'America/New_York', onClose() {}, onSaved() {}};
  const html = markup('EventsDialog', 'default', props);
  assert.match(html, /2027-03-14 02:30 does not exist in America\/New_York/);
  assert.match(html, /2027-11-07 01:30 happens twice in America\/New_York/);
  const h = mount('EventsDialog', 'default', props);
  h.submit();
  assert.equal(h.calls.length, 0);
  assert.match(h.html(), /role="alert"[^>]*>2027-03-14 02:30 does not exist/);
});

test('event times and recorded history are shown in the workspace zone, named', () => {
  const event = {eventId: randomUUID(), name: 'Open day', location: 'Hall', startsAt, endsAt, capacity: 1, status: 'closed',
    version: 1, confirmedCount: 0, waitlistedCount: 0, checkedInCount: 0};
  const detail = {event, ticketTypes: [], registrations: [], history: [{activityId: randomUUID(), action: 'registered', at: startsAt}]};
  const html = markup('EventsWorkspace', 'EventDetail', {detail, access: {write: false}, timeZone: zone, locale: 'en-GB'});
  assert.match(html, /2 Jan 2027, 09:00 Asia\/Riyadh/); assert.match(html, /2 Jan 2027, 11:00 Asia\/Riyadh/);
  assert.doesNotMatch(html, /UTC/);
  assert.match(markup('EventsWorkspace', 'EventDetail', {detail, access: {write: false}, locale: 'en-GB'}), /2 Jan 2027, 06:00 UTC/);
});

test('a follow-up due time is typed and recovered in the workspace zone', async () => {
  const event = {eventId: randomUUID(), name: 'Open day'};
  const person = {registrationId: randomUUID(), partyId: randomUUID(), displayName: 'Avery', status: 'checked_in', version: 2};
  const members = [{identityId: randomUUID(), displayName: 'Alex', role: 'admin'}];
  const h = mount('EventFollowUps', 'FollowUpDialog', {event, person, members, timeZone: zone, onClose() {}, onSaved() {}, onRefused() {}});
  assert.match(h.html(), /Due \(Asia\/Riyadh\)/);
  h.type('title', 'Call back'); h.type('ownerIdentityId', members[0].identityId); h.type('dueAt', '2027-01-02T09:00');
  h.submit();
  assert.equal(h.calls[0].body.dueAt, startsAt);
  const again = mount('EventFollowUps', 'FollowUpDialog', {event, person, members, timeZone: zone,
    recovery: {body: {title: 'Call back', ownerIdentityId: members[0].identityId, dueAt: startsAt}}});
  assert.equal(again.field('dueAt').props.value, '2027-01-02T09:00');
});

test('a volunteer shift is typed, sent and shown in the workspace zone', () => {
  const detail = {opportunity: {opportunityId: randomUUID(), name: 'Food bank', status: 'open'}, shifts: [], signups: []};
  const h = mount('VolunteerDialog', 'VolunteerDialog', {action: 'shift', detail, access: {write: true}, timeZone: zone, onClose() {}});
  assert.match(h.html(), /Starts \(Asia\/Riyadh\)/);
  h.type('name', 'Morning'); h.type('startsAt', '2027-01-02T09:00'); h.type('endsAt', '2027-01-02T11:00'); h.type('capacity', '4');
  h.submit();
  assert.deepEqual([h.calls[0].body.startsAt, h.calls[0].body.endsAt], [startsAt, endsAt]);
  const shift = {shiftId: randomUUID(), name: 'Morning', startsAt, endsAt, capacity: 4, confirmedCount: 0, waitlistedCount: 0};
  const card = markup('VolunteerSchedule', 'ShiftCard', {shift, timeZone: zone, locale: 'en-GB'});
  assert.match(card, /2 Jan 2027, 09:00 Asia\/Riyadh/);
  assert.match(markup('VolunteerReminders', 'ReminderDialog', {shift, opportunity: {name: 'Food bank'}, rule: {}, timeZone: zone}), /Starts [^<]*9:00 AM Asia\/Riyadh/);
});

test('actual service hours are typed in the workspace zone', () => {
  const detail = {opportunity: {opportunityId: randomUUID()}};
  const shift = {shiftId: randomUUID(), name: 'Morning', startsAt: '2026-01-02T06:00:00.000Z', endsAt: '2026-01-02T08:00:00.000Z'};
  const signup = {signupId: randomUUID(), shiftId: shift.shiftId, version: 1, status: 'confirmed', eligible: true, displayName: 'Avery'};
  const h = mount('VolunteerHours', 'HourDialog', {action: 'submit', access: {write: true}, detail, shift, signup, identityId: randomUUID(), timeZone: zone, onClose() {}});
  assert.match(h.html(), /Actual start \(Asia\/Riyadh\)/); assert.match(h.html(), /9:00 AM Asia\/Riyadh/);
  h.type('startsAt', '2026-01-02T09:00'); h.type('endsAt', '2026-01-02T10:30');
  assert.match(h.html(), /1 hr 30 min/);
  h.submit();
  assert.deepEqual([h.calls[0].body.startsAt, h.calls[0].body.endsAt], ['2026-01-02T06:00:00.000Z', '2026-01-02T07:30:00.000Z']);
});

const row = {caseId: randomUUID(), queueId: randomUUID(), queueName: 'Help', partyId: randomUUID(), partyName: 'Avery', subject: 'Question',
  status: 'open', partyActive: true, version: 3, ownerIdentityId: null, ownerActive: false, escalated: false, overdue: false, queueVersion: 1, queueActive: true, updatedAt: '2027-01-01T00:00:00.000Z'};
test('a case deadline is typed in the workspace zone and an untouched one keeps its instant', () => {
  const access = {role: 'owner', admin: true, writable: true, timeZone: zone};
  const dueAt = '2027-01-02T06:00:25.123Z';
  const h = mount('ServiceDialog', 'ServiceDialog', {access, action: 'deadline', row: {...row, dueAt}, onClose() {}});
  assert.equal(h.field('dueAt').props.value, '2027-01-02T09:00:25.123');
  assert.match(h.html(), /Deadline \(Asia\/Riyadh\)/); assert.match(h.html(), /2027-01-02 09:00:25.123 Asia\/Riyadh/);
  h.type('reason', 'Agreed date');
  h.submit();
  assert.equal(h.calls.length, 0); assert.match(h.html(), /Choose a different deadline/);
  h.type('dueAt', '2027-01-02T12:00'); h.submit();
  assert.equal(h.calls[0].body.dueAt, '2027-01-02T09:00:00.000Z');
});

test('a case follow-up due date is typed and shown in the workspace zone', async () => {
  const access = {role: 'owner', admin: true, writable: true, timeZone: zone};
  const member = {identityId: randomUUID(), displayName: 'Alex', role: 'admin'};
  const task = {taskId: randomUUID(), title: 'Call back', status: 'open', ownerIdentityId: member.identityId, dueAt: startsAt};
  const reply = linked => path => path.includes('members') ? {members: [member]} : {caseId: row.caseId, task: linked};
  const shown = mount('ServiceTask', 'ServiceTask', {access, row, onRecovery() {}, onRefused() {}}, reply(task));
  await shown.start();
  assert.match(shown.html(), /2027-01-02 09:00 Asia\/Riyadh/);
  const h = mount('ServiceTask', 'ServiceTask', {access, row, onRecovery() {}, onRefused() {}}, reply(null));
  await h.start();
  find(h.tree(), node => node.type === 'button' && node.props.children === 'Create follow-up').props.onClick();
  assert.match(h.html(), /Due \(Asia\/Riyadh\)/);
  h.type('title', 'Call back'); h.type('ownerIdentityId', member.identityId); h.type('dueAt', '2027-01-02T09:00');
  h.submit();
  assert.equal(h.calls.at(-1).body.dueAt, startsAt);
});

test('report preparation is typed, reviewed and listed in the workspace zone', async () => {
  const report = {reportId: randomUUID(), name: 'People', version: 1, definition: {dataset: 'people'}};
  const listed = {scheduleId: randomUUID(), reportId: report.reportId, reportVersion: 1, status: 'pending', dueAt: '2099-03-07T09:34:00.000Z'};
  const h = mount('ReportSchedules', 'default', {savedReports: {status: 'ready', reports: [report]}, options: [{dataset: 'people', canSave: true}],
    canWrite: true, display: {zone, locale: 'en-GB', clock: new Intl.DateTimeFormat('en-GB', {timeZone: zone, dateStyle: 'medium', timeStyle: 'short'})}, datasets: {}, refreshReports() {}},
  (path, options) => options.method === 'POST' ? new Promise(() => {}) : {schedules: [listed], hasMore: false});
  await h.start();
  assert.match(h.html(), /Preparation time \(Asia\/Riyadh\)/); assert.match(h.html(), /7 Mar 2099[^<]*12:34 \(Asia\/Riyadh\)/);
  find(h.tree(), node => node.props.name === 'scheduledReport').props.onChange({target: {value: report.reportId}});
  h.type('prepareAt', '2099-03-07T12:34');
  h.submit();
  assert.equal(h.calls.at(-1).body.dueAt, '2099-03-07T09:34:00.000Z');
});

test('helpers receive the workspace zone with their own data and see times in it', async () => {
  const eventId = randomUUID(), opportunityId = randomUUID();
  const event = {eventId, name: 'Open day', location: 'Hall', startsAt, endsAt, assignmentVersion: 1};
  const [listed] = await createHelperApi({request: async () => ({events: [{...event, timeZone: zone}]})}).list();
  assert.equal(listed.timeZone, zone);
  const roster = markup('EventHelpers', 'HelperRoster', {data: {event: listed, attendees: []}});
  assert.match(roster, /9:00 AM[^<]*<\/time>/); assert.match(roster, /Asia\/Riyadh/); assert.doesNotMatch(roster, /UTC/);
  assert.match(markup('EventHelpers', 'HelperRoster', {data: {event, attendees: []}}), /6:00 AM[\s\S]*UTC/);
  const opportunity = {opportunityId, name: 'Food bank', location: 'Hall', assignmentVersion: 1, timeZone: zone};
  const api = createSelfApi({request: async path => path.includes('?')
    ? {opportunity, preference: {enabled: false, version: 0}, shifts: []}
    : {opportunities: [{...opportunity, reminderCount: 0, nextReminderAt: null}]}});
  assert.equal((await api.list())[0].timeZone, zone);
  assert.equal((await api.detail(opportunity)).opportunity.timeZone, zone);
});

const ny = 'America/New_York', secondPass = '2027-11-07T06:30:00.000Z', firstPass = '2027-11-07T05:30:00.000Z';
const inputTag = (html, name) => html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))?.[0] ?? '';
const nyAccess = {role: 'owner', admin: true, writable: true, timeZone: ny};
const serviceDeadline = dueAt => mount('ServiceDialog', 'ServiceDialog', {access: nyAccess, action: 'deadline', row: {...row, dueAt}, onClose() {}});

test('an untouched second occurrence of a repeated hour is not reported as the first', () => {
  const h = serviceDeadline(secondPass);
  assert.doesNotMatch(h.html(), /first one is used/);
  assert.match(h.html(), /happens twice[^<]*second one, is kept/);
  const task = {taskId: randomUUID(), title: 'Call', details: null, status: 'open', ownerIdentityId: randomUUID(), dueAt: secondPass, reminderAt: secondPass, version: 1};
  const editor = markup('TaskDetailsEditor', 'default', {task, members: [], writable: true, timeZone: ny});
  assert.doesNotMatch(editor, /first one is used/);
  assert.equal(editor.match(/second one, is kept/g)?.length, 2);
});

test('an untouched deadline is compared with the saved instant, also in the repeated hour', () => {
  const h = serviceDeadline(secondPass);
  h.type('reason', 'Agreed date'); h.submit();
  assert.equal(h.calls.length, 0);
  assert.match(h.html(), /Choose a different deadline/);
});

test('a kept event request is resumed in the zone it was typed in', () => {
  const fields = {name: 'Open day', location: 'Hall', startsAt: '2027-01-02T09:00', endsAt: '2027-01-02T11:00', capacity: '10',
    ticketTypes: [{name: 'General', capacity: '10'}], person: null, reason: ''};
  const h = mount('EventsDialog', 'default', {action: 'create', access: {write: true, admin: true}, recovery: {fields, zone}, timeZone: ny, onClose() {}, onSaved() {}});
  h.submit();
  assert.deepEqual([h.calls[0].body.startsAt, h.calls[0].body.endsAt], [startsAt, endsAt]);
  const html = markup('EventsDialog', 'default', {action: 'create', access: {write: true, admin: true}, recovery: {fields, zone}, timeZone: ny});
  assert.match(html, /Starts \(Asia\/Riyadh\)/);
});

test('a repeated time is told apart by its offset and ordinary times are unchanged', () => {
  for (const show of [value => zonedStamp(value, ny), value => zonedTime(value, ny, 'en-US'), value => volunteerTime(value, 'en-US', ny)]) {
    assert.match(show(firstPass), /America\/New_York \(UTC-04:00\)$/);
    assert.match(show(secondPass), /America\/New_York \(UTC-05:00\)$/);
    assert.match(show('2027-11-07T12:00:00.000Z'), /America\/New_York$/);
  }
  const schedule = markup('TaskDetailsEditor', 'default', {members: [], writable: false, timeZone: ny,
    task: {taskId: randomUUID(), title: 'Call', details: null, status: 'open', ownerIdentityId: randomUUID(), dueAt: secondPass, reminderAt: null, version: 1}});
  assert.match(schedule, /second one, is kept/);
  const roster = markup('EventHelpers', 'HelperRoster', {data: {event: {eventId: randomUUID(), name: 'Night', location: 'Hall',
    startsAt: firstPass, endsAt: secondPass, assignmentVersion: 1, timeZone: ny}, attendees: []}});
  assert.match(roster, /\(UTC-04:00\)[\s\S]*\(UTC-05:00\)/);
});

test('a time note is tied to its field and a refused time is marked differently from an advisory', () => {
  const fields = {name: 'Night', location: 'Hall', startsAt: '2027-03-14T02:30', endsAt: '2027-11-07T01:30', capacity: '10',
    ticketTypes: [{name: 'General', capacity: '10'}], person: null, reason: ''};
  const html = markup('EventsDialog', 'default', {action: 'create', access: {write: true, admin: true}, recovery: {fields}, timeZone: ny});
  const [starts, ends] = html.match(/<input[^>]*type="datetime-local"[^>]*>/g);
  assert.match(starts, /aria-invalid="true"/); assert.doesNotMatch(ends, /aria-invalid/);
  for (const [input, words, className] of [[starts, /does not exist/, 'prod-time-note prod-inline-error'], [ends, /happens twice/, 'prod-time-note']]) {
    const id = input.match(/aria-describedby="([^"]+)"/)?.[1];
    const note = html.match(new RegExp(`<p id="${id}"[^>]*>[^<]*</p>`))?.[0] ?? '';
    assert.match(note, words); assert.match(note, new RegExp(`class="${className}"`)); assert.match(note, /role="status"/);
  }
  const plain = serviceDeadline('2027-01-02T06:00:00.000Z').html();
  assert.doesNotMatch(inputTag(plain, 'dueAt'), /aria-invalid|aria-describedby/);
  const styles = readFileSync(new URL('../src/production/production.css', import.meta.url), 'utf8');
  assert.match(styles, /\.prod-time-note\{[^}]*font-size:\.8125rem/);
  assert.match(styles, /input\[type=datetime-local\]\[aria-invalid=true\]\{[^}]*var\(--alert\)/);
});

test('the relationship timeline shows the workspace zone and names it', () => {
  const initialData = {items: [{kind: 'activity', id: 'a', version: 1, summary: 'Called', occurredAt: startsAt}]};
  const html = markup('RecordTimeline', 'default', {subjectId: randomUUID(), initialData, timeZone: zone, locale: 'en-US'});
  assert.match(html, /Jan 2, 2027, 9:00 AM Asia\/Riyadh/);
  assert.match(markup('RecordTimeline', 'default', {subjectId: randomUUID(), initialData, locale: 'en-US'}), /6:00 AM UTC/);
});

test('the workspace hands its configured time zone to every screen with dates and times', () => {
  const code = transformSync(readFileSync(new URL('../src/production/CrmWorkspace.jsx', import.meta.url), 'utf8'), {loader: 'jsx', format: 'cjs'}).code;
  const stubs = new Map();
  const stub = name => {if (!stubs.has(name)) stubs.set(name, Object.assign(() => null, {screen: name})); return stubs.get(name);};
  const react = {...React, useState: v => [typeof v === 'function' ? v() : v, () => {}], useRef: v => ({current: v}), useEffect() {}, useMemo: fn => fn(),
    lazy: load => stub(String(load).match(/(\w+)\.jsx/)[1])};
  const module = {exports: {}};
  new Function('require', 'module', 'exports', code)(id => id === 'react' ? react : id.endsWith('.css') ? {} : wordingModules[id]
    || {__esModule: true, default: stub(id.match(/(\w+)\.\w+$/)?.[1] ?? id)}, module, module.exports);
  const capabilities = {read: true, write: true, export: true};
  const modules = ['core', 'volunteer', 'events', 'service', 'grants', 'sales'].map(code => ({code, name: code, state: 'enabled', capabilities,
    config: code === 'core' ? {displayTimezone: zone} : {}}));
  const membership = {membershipId: randomUUID(), tenantId: randomUUID(), role: 'owner', status: 'active', version: 1};
  const party = {partyId: randomUUID(), partyType: 'person', displayName: 'Avery', status: 'active', version: 1};
  const screen = (initialRoute, name, parties = [party]) => {
    const tree = module.exports.default({client: {}, session: {identity: {identityId: randomUUID(), displayName: 'A'}, membership}, memberships: [membership],
      modules, initialRoute, initialParties: parties});
    const found = find(tree, node => node.type.screen === name);
    assert.ok(found, name);
    return found.props;
  };
  assert.equal(screen('volunteer', 'VolunteerWorkspace').timeZone, zone);
  assert.equal(screen('events', 'EventsWorkspace').timeZone, zone);
  assert.equal(screen('service', 'ServiceWorkspace').access.timeZone, zone);
  assert.equal(screen('people', 'RelationshipWorkspace').timeZone, zone);
  assert.equal(screen('work', 'RecordTimeline').timeZone, zone);
  assert.equal(screen('work', 'WorkTasks').timeZone, zone);
  assert.equal(screen('audit', 'AuditWorkspace').timeZone, zone);
  assert.equal(screen('settings', 'WorkspaceConnection').timeZone, zone);
  assert.equal(screen('settings', 'WorkspaceInvitations').timeZone, zone);
  assert.equal(screen('security', 'AccountSecurity').timeZone, zone);
  assert.equal(screen('directory', 'DirectoryWorkspace').timeZone, zone);
  assert.equal(screen('sales', 'PipelineBoard').timeZone, zone);
  assert.equal(screen('grants', 'GrantsWorkspace').timeZone, zone);
  // After a reload nothing is selected: the task list is still there and still opens records.
  assert.equal(typeof screen('work', 'WorkTasks', []).openRecord, 'function');
});

test('a saved moment is formatted the same way everywhere and can keep its seconds', () => {
  assert.equal(zonedTime('2027-01-02T06:00:05.000Z', zone, 'en-GB', 'medium'), '2 Jan 2027, 09:00:05 Asia/Riyadh');
});

test('lists under a person date activity by the workspace day', () => {
  const late = '2027-01-02T22:30:00.000Z';
  const {LISTS} = load('PersonSection', React);
  const [activity] = LISTS.timeline;
  assert.match(activity.row({summary: 'Called', occurredAt: late}, 'en-US', zone), /2027-01-03/);
  assert.match(activity.row({summary: 'Called', occurredAt: late}, 'en-US'), /2027-01-02/);
});

test('a volunteer’s recorded history is shown in the workspace zone', () => {
  const items = [{activityId: randomUUID(), action: 'created', at: startsAt, actorIdentityId: randomUUID()}];
  const html = markup('VolunteerSchedule', 'HistoryEntries', {items, timeZone: zone, locale: 'en-GB'});
  assert.match(html, /2 Jan 2027, 09:00 Asia\/Riyadh/);
});

// PlatformConsole spans organizations.
// A giving statement's issue day matches the stored PDF, which the server dates in UTC.
test('no screen prints a saved moment in browser time or as a raw stamp', () => {
  const folder = new URL('../src/production/', import.meta.url);
  const forbidden = [/new Date\([^()]*\)\.toLocale(?:Date|Time)?String\((?![^;\n]*timeZone)/, /(?:At|\bat)\)?\??\.slice\(0, ?1[016]\)/,
    /[>·]\s*\{[\w.]*(?:At|\.at)\}/, /toISOString\(\)\}<\/time>/, /\.replace\('T', ?' '\)[^\n]*UTC/];
  const found = readdirSync(folder).filter(name => name.endsWith('.jsx') && !['PlatformConsole.jsx', 'FundraisingStatements.jsx'].includes(name))
    .flatMap(name => readFileSync(new URL(name, folder), 'utf8').split('\n').flatMap((line, index) =>
      forbidden.some(pattern => pattern.test(line)) ? [`${name}:${index + 1}`] : []));
  assert.deepEqual(found, []);
});
