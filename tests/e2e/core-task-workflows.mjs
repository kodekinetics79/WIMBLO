import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {chromium} from 'playwright-core';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login, openPeople, responseFor, noOverflow} from './core-journey.mjs';

const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const panel = page => page.getByRole('region', {name: 'Task details editor', exact: true});
const editor = page => panel(page).getByRole('form', {name: 'Edit task details', exact: true});
const form = (page, name) => page.getByRole('form', {name, exact: true});
const iso = value => value === null ? null : new Date(value).toISOString();
async function result(pending, expected) {
  const response = await pending, body = await response.json();
  assert.equal(response.status(), expected, JSON.stringify(body));
  return body;
}
async function selectTask(page, party, taskId) {
  await page.locator('.party-list').getByRole('button').filter({hasText: party.displayName}).click();
  await page.getByRole('heading', {name: party.displayName, exact: true}).waitFor();
  const read = responseFor(page, `/api/crm/tasks/${taskId}`, 'GET');
  await page.getByRole('combobox', {name: 'Saved task', exact: true}).selectOption(taskId);
  const response = await result(read, 200);
  await panel(page).locator(`p[data-version="${response.task.version}"]`).waitFor();
  return response.task;
}
async function save(page, taskId, expected = 200) {
  const pending = responseFor(page, `/api/crm/tasks/${taskId}`, 'PATCH');
  await editor(page).getByRole('button', {name: 'Save task details', exact: true}).click();
  const body = await result(pending, expected);
  if (expected === 200) {
    await panel(page).getByRole('status').filter({hasText: 'Task saved.'}).waitFor();
    await panel(page).locator(`p[data-version="${body.task.version}"]`).waitFor();
  }
  return body.task;
}
async function facts(harness, tenantId, taskId) {
  return harness.tenantPool.withTenantSession(tenantId, async session => ({
    tasks: (await session.query('SELECT task_id,subject_id,title,details,status,owner_identity_id,due_at,reminder_at,completed_at,version FROM crm_tasks WHERE task_id=$1', [taskId])).rows,
    events: (await session.query('SELECT event_id,task_id,subject_id,action,actor_identity_id,details FROM crm_task_events WHERE task_id=$1 ORDER BY occurred_at,event_id', [taskId])).rows,
    jobs: (await session.query("SELECT job_id,tenant_id,kind,idempotency_key,payload,state,available_at,attempts,completed_at FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND kind='crm.task_reminder' AND payload->>'taskId'=$2 ORDER BY created_at,job_id", [tenantId, taskId])).rows,
  }));
}
function assertTask(fact, task) {
  assert.equal(fact.tasks.length, 1);
  const row = fact.tasks[0];
  assert.deepEqual({taskId: row.task_id, subjectId: row.subject_id, title: row.title, details: row.details, status: row.status,
    ownerIdentityId: row.owner_identity_id, dueAt: iso(row.due_at), reminderAt: iso(row.reminder_at), version: row.version},
  {taskId: task.taskId, subjectId: task.subjectId, title: task.title, details: task.details, status: task.status,
    ownerIdentityId: task.ownerIdentityId, dueAt: task.dueAt, reminderAt: task.reminderAt, version: task.version});
  assert.equal(Boolean(row.completed_at), task.status === 'completed');
}
async function accessibility(page, state) {
  // Evaluate the installed audit tool through Playwright; keep the application's
  // strict script-src policy intact (no injected script tag or bypassCSP context).
  await page.evaluate(axeSource);
  const report = await panel(page).evaluate(async element => window.axe.run(element, {
    runOnly: {type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa']},
  }));
  const violations = report.violations.map(item => ({id: item.id, impact: item.impact, targets: item.nodes.map(node => node.target)}));
  assert.deepEqual(violations, [], `${state}: actual task panel accessibility violations`);
  return {state, engine: `axe-core ${report.testEngine.version}`, rules: ['wcag2a', 'wcag2aa', 'wcag21aa'],
    violations: violations.length, passes: report.passes.length, incomplete: report.incomplete.length,
    incompleteDetails: report.incomplete.map(item => ({id: item.id, impact: item.impact,
      nodes: item.nodes.map(node => ({target: node.target, summary: node.failureSummary}))}))};
}

// Real production UI/API/PG, empty disposable tenants, business records created in
// the UI. No route fulfillment, synthetic success, database seeds or delivery stub.
// Task times are typed in the workspace zone, not the browser's.
async function useNewYorkWorkspace(page) {
  assert.equal(await page.evaluate(async () => {
    const me = await (await fetch('/api/auth/me')).json(), {settings} = await (await fetch('/api/crm/settings')).json();
    const {version, brandingName, locale, defaultCurrency} = settings;
    return (await fetch('/api/crm/settings', {method: 'PUT', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': me.csrfToken},
      body: JSON.stringify({expectedVersion: version, brandingName, locale, defaultCurrency, displayTimezone: 'America/New_York'})})).status;
  }), 200);
  await page.reload();
}

export async function runCoreTasks({root, chrome}) {
  let browser, harness, cleanupHarness, stopping = false;
  const journeys = [];
  const interrupted = async () => {
    if (stopping) return;
    stopping = true;
    try {await closeCoreAcceptance(browser, cleanupHarness);} catch (error) {console.error(`Core tasks cleanup: ${error.message}`);}
    process.exit(130);
  };
  process.once('SIGINT', interrupted); process.once('SIGTERM', interrupted);
  try {
    harness = await createProductionHarness(root, cleanup => {cleanupHarness = cleanup;});
    browser = await chromium.launch({executablePath: chrome, headless: true,
      args: ['--disable-background-networking','--ignore-certificate-errors', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    for (const viewport of [{name: 'desktop', width: 1440, height: 900}, {name: 'mobile', width: 390, height: 844}]) {
      console.log(`Core tasks: ${viewport.name} starting actual PostgreSQL journey`);
      const mobile = viewport.name === 'mobile', account = harness.accounts[viewport.name];
      const options = {viewport: {width: viewport.width, height: viewport.height}, isMobile: mobile, hasTouch: mobile,
        ignoreHTTPSErrors: true, serviceWorkers: 'block', timezoneId: 'America/New_York'};
      const context = await browser.newContext(options);
      context.setDefaultTimeout(15_000);
      const errors = [], remote = [], serverErrors = [], writes = [], axe = [];
      const observe = observed => observed.on('page', page => {
        page.on('pageerror', error => errors.push(error.message));
        page.on('request', request => {
          const url = new URL(request.url());
          if (url.origin !== harness.origin) remote.push(url.origin);
          if (request.method() === 'PATCH' && url.pathname.startsWith('/api/crm/tasks/')) writes.push(request.postDataJSON());
        });
        page.on('response', response => {if (response.status() >= 500) serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
      });
      observe(context);
      try {
        const initial = await harness.tenantPool.withTenantSession(account.tenantId, session => session.query('SELECT (SELECT count(*)::int FROM parties) AS parties,(SELECT count(*)::int FROM crm_tasks) AS tasks'));
        assert.deepEqual(initial.rows[0], {parties: 0, tasks: 0});
        const page = await context.newPage();
        await login(page, harness.origin, account.owner, 'owner'); await useNewYorkWorkspace(page); await openPeople(page, mobile);
        await page.getByRole('heading', {name: 'No relationships yet', exact: true}).waitFor();
        const displayName = `Task journey ${viewport.name} ${randomUUID()}`;
        await page.getByRole('button', {name: 'Add relationship', exact: true}).click();
        const create = form(page, 'Add relationship');
        await create.getByLabel('Display name', {exact: true}).fill(displayName);
        await create.getByLabel('First name', {exact: true}).fill('Task');
        await create.getByLabel('Last name', {exact: true}).fill(displayName);
        const creating = responseFor(page, '/api/crm/people', 'POST');
        await create.getByRole('button', {name: 'Create relationship', exact: true}).click();
        const {party} = await result(creating, 201);
        await page.getByRole('heading', {name: displayName, exact: true}).waitFor();
        const title = `Task ${viewport.name} ${randomUUID()}`, taskForm = form(page, 'Create task');
        await page.locator('[data-action="task"]').click();
        await taskForm.getByLabel('Task title', {exact: true}).fill(title);
        await taskForm.getByRole('combobox', {name: 'Task owner', exact: true}).selectOption(account.owner.identityId);
        const creatingTask = responseFor(page, `/api/crm/subjects/${party.partyId}/tasks`, 'POST');
        await taskForm.getByRole('button', {name: 'Create task', exact: true}).click();
        let {task} = await result(creatingTask, 201);
        assert.equal(task.version, 1); assert.equal(task.ownerIdentityId, account.owner.identityId);
        // Creation refreshes the surrounding relationship. Start advanced editing
        // from an explicit persisted selection after a real document reload.
        await page.reload(); task = await selectTask(page, party, task.taskId);
        await panel(page).getByText('Reminders appear in this record’s timeline.', {exact: true}).waitFor();
        assert.equal((await facts(harness, account.tenantId, task.taskId)).jobs.length, 0);

        const year = new Date().getUTCFullYear() + 1;
        const dueLocal = `${year}-07-15T10:30:25.123`, reminderLocal = `${year}-07-14T09:15`;
        const dueIso = `${year}-07-15T14:30:25.123Z`, reminderIso = `${year}-07-14T13:15:00.000Z`;
        await editor(page).getByLabel('Task title', {exact: true}).fill(`${title} edited`);
        await editor(page).getByRole('textbox', {name: 'Task details', exact: true}).fill('Persisted advanced task details.\nSecond line retained.');
        assert.equal(await panel(page).count(), 1, 'Selected task panel remains mounted while editing');
        await editor(page).getByRole('combobox', {name: 'Task status', exact: true}).selectOption('in_progress');
        await editor(page).getByRole('combobox', {name: 'Task owner', exact: true}).selectOption(account.viewer.identityId);
        await editor(page).getByLabel('Due date and time (America/New_York)', {exact: true}).fill(dueLocal);
        await editor(page).getByLabel('Reminder date and time (America/New_York)', {exact: true}).fill(reminderLocal);
        task = await save(page, task.taskId);
        assert.equal(task.version, 2); assert.equal(task.ownerIdentityId, account.viewer.identityId);
        assert.equal(task.dueAt, dueIso); assert.equal(task.reminderAt, reminderIso);
        assert.deepEqual(Object.keys(writes.at(-1)).sort(), ['expectedVersion', 'title', 'details', 'status', 'ownerIdentityId', 'dueAt', 'reminderAt'].sort());
        const scheduled = await facts(harness, account.tenantId, task.taskId); assertTask(scheduled, task);
        assert.equal(scheduled.jobs.length, 1);
        const job = scheduled.jobs[0];
        assert.deepEqual(job.payload, {taskId: task.taskId, subjectId: party.partyId, expectedTaskVersion: task.version});
        assert.equal(job.idempotency_key, `crm.task-reminder:${task.taskId}:${task.version}`);
        assert.equal(iso(job.available_at), reminderIso); assert.equal(job.state, 'ready');
        assert.equal(job.attempts, 0); assert.equal(job.completed_at, null);
        assert.equal(scheduled.events.some(event => event.action === 'reminder_due'), false);
        const scheduleEvidence = {jobId: job.job_id, expectedTaskVersion: job.payload.expectedTaskVersion, availableAt: reminderIso, state: job.state, attempts: job.attempts};
        console.log(`Core tasks: ${viewport.name} durable reminder job verified at task version ${task.version}`);
        await page.reload(); task = await selectTask(page, party, task.taskId);
        assert.equal(await editor(page).getByRole('textbox', {name: 'Task details', exact: true}).inputValue(), task.details);
        assert.equal(await editor(page).getByRole('combobox', {name: 'Task owner', exact: true}).inputValue(), account.viewer.identityId);
        assert.equal(await editor(page).getByLabel('Due date and time (America/New_York)', {exact: true}).inputValue(), dueLocal);
        assert.equal(await editor(page).getByLabel('Reminder date and time (America/New_York)', {exact: true}).inputValue(), reminderLocal);
        assert.deepEqual(await facts(harness, account.tenantId, task.taskId), scheduled);
        await editor(page).getByLabel('Task title', {exact: true}).focus();
        await page.keyboard.press('Tab'); assert.equal(await page.evaluate(() => document.activeElement.name), 'details');
        await noOverflow(page); axe.push(await accessibility(page, 'advanced-edit'));

        await editor(page).getByRole('textbox', {name: 'Task details', exact: true}).fill('');
        for (const label of ['Due date and time (America/New_York)', 'Reminder date and time (America/New_York)']) await editor(page).getByLabel(label, {exact: true}).fill('');
        task = await save(page, task.taskId);
        assert.equal(task.version, 3); assert.equal(task.details, null); assert.equal(task.dueAt, null); assert.equal(task.reminderAt, null);
        const cleared = await facts(harness, account.tenantId, task.taskId); assertTask(cleared, task);
        assert.deepEqual(cleared.jobs, scheduled.jobs, 'Clearing a reminder retains its existing durable job; stale-version suppression belongs to the real worker');
        for (const status of ['completed', 'open', 'cancelled']) {
          const version = task.version;
          await editor(page).getByRole('combobox', {name: 'Task status', exact: true}).selectOption(status);
          task = await save(page, task.taskId);
          assert.equal(task.status, status); assert.equal(task.version, version + 1);
          assertTask(await facts(harness, account.tenantId, task.taskId), task);
        }

        // The second authenticated tab holds a real stale version; no mocked 409.
        const stale = await context.newPage(); await stale.goto(page.url()); await selectTask(stale, party, task.taskId);
        const draft = `${title} retained conflict draft`;
        await editor(stale).getByLabel('Task title', {exact: true}).fill(draft);
        await editor(stale).getByRole('textbox', {name: 'Task details', exact: true}).fill('Preserve this draft through conflict review.');
        await editor(page).getByLabel('Task title', {exact: true}).fill(`${title} concurrent server edit`);
        await editor(page).getByRole('combobox', {name: 'Task owner', exact: true}).selectOption(account.owner.identityId);
        task = await save(page, task.taskId); assert.equal(task.version, 7);
        const beforeConflict = await facts(harness, account.tenantId, task.taskId);
        await save(stale, task.taskId, 409);
        await panel(stale).getByRole('alert').filter({hasText: 'changed elsewhere'}).waitFor();
        assert.equal(await editor(stale).getByLabel('Task title', {exact: true}).inputValue(), draft);
        assert.equal(await editor(stale).getByRole('button', {name: 'Save task details', exact: true}).isDisabled(), true);
        assert.deepEqual(await facts(harness, account.tenantId, task.taskId), beforeConflict, 'Rejected stale save cannot alter records, events or jobs');
        const countBeforeReview = writes.length;
        await panel(stale).getByRole('button', {name: 'Reload current task for review', exact: true}).click();
        await panel(stale).getByRole('button', {name: 'I reviewed the current task', exact: true}).waitFor();
        assert.equal(writes.length, countBeforeReview);
        assert.equal(await editor(stale).getByRole('button', {name: 'Save task details', exact: true}).isDisabled(), true);
        assert.equal(await editor(stale).getByLabel('Task title', {exact: true}).inputValue(), draft);
        await panel(stale).getByRole('region', {name: 'Current saved task for review', exact: true}).getByText(task.title, {exact: true}).waitFor();
        await noOverflow(stale); axe.push(await accessibility(stale, 'conflict-review'));
        await panel(stale).getByRole('button', {name: 'I reviewed the current task', exact: true}).click();
        assert.equal(writes.length, countBeforeReview, 'Review acknowledgement must not submit automatically');
        task = await save(stale, task.taskId); assert.equal(task.version, 8); assert.equal(task.title, draft);
        assert.equal(writes.at(-1).expectedVersion, 7);
        await stale.close(); await page.reload(); task = await selectTask(page, party, task.taskId);
        assert.equal(await editor(page).getByLabel('Task title', {exact: true}).inputValue(), draft);
        assert.equal(await editor(page).getByLabel('Due date and time (America/New_York)', {exact: true}).inputValue(), '');
        assert.equal(await editor(page).getByLabel('Reminder date and time (America/New_York)', {exact: true}).inputValue(), '');
        const final = await facts(harness, account.tenantId, task.taskId); assertTask(final, task);
        assert.deepEqual(final.jobs, scheduled.jobs);
        assert.equal(final.events.length, 8); assert.ok(final.events.every(event => event.actor_identity_id === account.owner.identityId));
        assert.deepEqual(final.events.map(event => event.action), ['created', 'updated', 'updated', 'completed', 'reopened', 'cancelled', 'updated', 'updated']);
        assert.deepEqual(final.events.map(event => event.details.status), ['open', 'in_progress', 'in_progress', 'completed', 'open', 'cancelled', 'cancelled', 'cancelled']);
        assert.equal(final.events.some(event => event.action === 'reminder_due'), false, 'No worker ran: never claim a reminder was delivered');

        const viewerContext = await browser.newContext(options); viewerContext.setDefaultTimeout(15_000); observe(viewerContext);
        try {
          const viewer = await viewerContext.newPage(); await login(viewer, harness.origin, account.viewer, 'viewer'); await openPeople(viewer, mobile);
          const visible = await selectTask(viewer, party, task.taskId); assert.equal(visible.version, task.version);
          await panel(viewer).getByText(/This task is read-only/).waitFor();
          assert.equal(await editor(viewer).getByLabel('Task title', {exact: true}).isDisabled(), true);
          assert.equal(await editor(viewer).getByRole('button', {name: 'Save task details', exact: true}).count(), 0);
          const denied = await viewer.evaluate(async ({taskId, version}) => {
            const me = await fetch('/api/auth/me').then(response => response.json());
            const response = await fetch(`/api/crm/tasks/${taskId}`, {method: 'PATCH', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': me.csrfToken}, body: JSON.stringify({expectedVersion: version, title: 'Viewer must not save this'})});
            return {status: response.status, role: me.membership.role, csrf: Boolean(me.csrfToken)};
          }, {taskId: task.taskId, version: task.version});
          assert.deepEqual(denied, {status: 403, role: 'viewer', csrf: true});
          assert.deepEqual(await facts(harness, account.tenantId, task.taskId), final);
          await noOverflow(viewer); axe.push(await accessibility(viewer, 'viewer-read-only'));
        } finally {await viewerContext.close();}
        if (journeys.length) {
          const other = journeys[0];
          const denied = await page.evaluate(async ({taskId, version}) => {
            const me = await fetch('/api/auth/me').then(response => response.json());
            const read = await fetch(`/api/crm/tasks/${taskId}`);
            const write = await fetch(`/api/crm/tasks/${taskId}`, {method: 'PATCH', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': me.csrfToken}, body: JSON.stringify({expectedVersion: version, title: 'Cross tenant change must fail'})});
            return {read: read.status, write: write.status};
          }, other);
          assert.deepEqual(denied, {read: 404, write: 404});
          assert.deepEqual(await facts(harness, account.tenantId, task.taskId), final);
        }
        assert.deepEqual(errors, []); assert.deepEqual(remote, []); assert.deepEqual(serverErrors, []);
        journeys.push({viewport: viewport.name, dimensions: {width: viewport.width, height: viewport.height}, partyId: party.partyId,
          taskId: task.taskId, version: task.version, advancedEdit: true, reassignment: true, exactIso: true, nullClearing: true,
          statuses: ['open', 'in_progress', 'completed', 'cancelled'], staleReviewRetry: true, persistedReload: true,
          taskAuditEvents: final.events.length, durableReminder: scheduleEvidence, reminderDeliveryExecuted: false,
          viewerReadOnly: true, viewerWriteStatus: 403, crossTenant: mobile, keyboard: 'title-to-details', noOverflow: true, axe});
        console.log(`Core tasks: ${viewport.name} passed; axe violations ${axe.map(item => `${item.state}=${item.violations}`).join(', ')}`);
      } finally {await context.close();}
    }
    assert.equal(harness.securityEvents.filter(event => event.status >= 500).length, 0);
  } finally {
    try {await closeCoreAcceptance(browser, cleanupHarness);}
    finally {process.removeListener('SIGINT', interrupted); process.removeListener('SIGTERM', interrupted);}
  }
  return {mode: 'journey', scope: 'core-task-workflows', journeys, cleanup: true, schemaVersion: harness.schemaVersion,
    excluded: ['reminder processor execution', 'email delivery', 'restart durability', 'production deployment', 'whole Core acceptance']};
}
