import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {createHash} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createClamAvDocumentScanner} from '../server/production/crmDocumentScanner.js';
import {createScannerHealth} from '../server/production/scannerHealth.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const input = (bytes = Buffer.from('CRM document')) => ({bytes, sha256: digest(bytes), contentType: 'text/plain'});

// A real local socket carrying synthetic clamd replies: protocol contract evidence,
// not proof of malware detection or an installed ClamAV signature database.
async function daemon(t, respond, {unix = false, host = '127.0.0.1', onConnect} = {}) {
  const sockets = new Set();
  const received = [];
  let connections = 0;
  const server = net.createServer(socket => {
    connections++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    onConnect?.(socket);
    let wire = Buffer.alloc(0);
    socket.on('data', data => {
      wire = Buffer.concat([wire, data]);
      if (wire.length < 10) return;
      assert.equal(wire.subarray(0, 10).toString(), 'zINSTREAM\0');
      let offset = 10;
      const chunks = [];
      while (offset + 4 <= wire.length) {
        const length = wire.readUInt32BE(offset);
        offset += 4;
        if (!length) {
          assert.equal(offset, wire.length, 'no data after the terminator');
          received.push({bytes: Buffer.concat(chunks), sizes: chunks.map(chunk => chunk.length)});
          respond(socket);
          return;
        }
        if (offset + length > wire.length) return;
        chunks.push(wire.subarray(offset, offset + length));
        offset += length;
      }
    });
  });
  const directory = unix ? await mkdtemp(join(tmpdir(), 'clam-')) : null;
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    if (directory) await rm(directory, {recursive: true, force: true});
  });
  const socketPath = directory && join(directory, 's');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(unix ? {path: socketPath} : {host, port: 0}, resolve);
  });
  return {options: unix ? {socketPath} : {host, port: server.address().port}, received, connections: () => connections};
}

test('no configured scanner explicitly returns unavailable', async () => {
  const scanDocument = createClamAvDocumentScanner();
  assert.equal(typeof scanDocument, 'function');
  assert.deepEqual(await scanDocument(input()), {status: 'unavailable', reason: 'not_configured'});
});

test('configuration rejects nonlocal, ambiguous and unbounded settings', () => {
  for (const options of [
    {socketPath: 'relative.sock'}, {socketPath: '/tmp/clam\0sock'},
    {socketPath: '/tmp/clam.sock', host: '127.0.0.1', port: 3310},
    {host: 'localhost', port: 3310}, {host: '0.0.0.0', port: 3310},
    {host: '192.0.2.1', port: 3310}, {host: '::ffff:127.0.0.1', port: 3310},
    {host: '127.0.0.1'}, {port: 3310}, {host: '::1', port: 0},
    {host: '::1', port: 65536}, {host: '::1', port: '3310'},
    {timeoutMs: 0}, {timeoutMs: 30001}, {timeoutMs: Infinity},
    {maxBytes: 0}, {maxBytes: 1048577}, {maxBytes: 1.5},
    {maxReplyBytes: 0}, {maxReplyBytes: 8193}, {engine: 'fake'},
  ]) assert.throws(() => createClamAvDocumentScanner(options), TypeError, JSON.stringify(options));
});

for (const endpoint of [{unix: true}, {}, {host: '::1'}]) {
  test(`clean receipt binds exact framed bytes and engine (${JSON.stringify(endpoint)})`, async t => {
    const fake = await daemon(t, socket => socket.end('stream: OK\0'), endpoint);
    const scan = createClamAvDocumentScanner(fake.options);
    const request = input(Buffer.alloc(1048576, 0xa5));
    assert.deepEqual(await scan(request), {status: 'clean', sha256: request.sha256, engine: 'ClamAV'});
    assert.deepEqual(fake.received[0].bytes, request.bytes);
    assert.ok(fake.received[0].sizes.length > 1);
    assert.ok(fake.received[0].sizes.every(size => size <= 65536));
  });
}

test('EICAR-like FOUND reply is quarantined (synthetic protocol evidence only)', async t => {
  const fake = await daemon(t, socket => socket.end('stream: Win.Test.EICAR_HDB-1 FOUND\0'));
  const request = input();
  assert.deepEqual(await createClamAvDocumentScanner(fake.options)(request), {
    status: 'quarantined', sha256: request.sha256, engine: 'ClamAV',
  });
});

test('fragmented reply is accepted only when the complete response closes', async t => {
  const fake = await daemon(t, socket => {
    socket.write('stream: ');
    setImmediate(() => {socket.write('OK'); setImmediate(() => socket.end('\0'));});
  });
  assert.equal((await createClamAvDocumentScanner(fake.options)(input())).status, 'clean');
});

test('invalid bytes or SHA fail before connecting; configured byte bound is enforced', async t => {
  const fake = await daemon(t, socket => socket.end('stream: OK\0'));
  const scan = createClamAvDocumentScanner({...fake.options, maxBytes: 12});
  for (const request of [input(Buffer.alloc(0)), input(Buffer.alloc(13)),
    {...input(), bytes: 'CRM document'}, {...input(), sha256: '0'.repeat(64)},
    {...input(), sha256: input().sha256.toUpperCase()}, {...input(), sha256: null},
    {...input(), signal: {}}, null]) {
    assert.equal((await scan(request)).status, 'unavailable');
  }
  assert.equal(fake.connections(), 0);
  assert.equal((await scan(input())).status, 'clean');
});

test('caller mutation cannot change scanned bytes after SHA validation', async t => {
  const fake = await daemon(t, socket => socket.end('stream: OK\0'));
  const request = input();
  const original = Buffer.from(request.bytes);
  const pending = createClamAvDocumentScanner(fake.options)(request);
  request.bytes.fill(0);
  const receipt = await pending;
  assert.equal(receipt.sha256, digest(original));
  assert.deepEqual(fake.received[0].bytes, original);
});

for (const reply of ['', 'stream: OK', 'stream: OK\n', 'other: OK\0',
  'stream: NOT OK\0', 'stream:  FOUND\0', 'stream: scanner failed ERROR\0',
  'INSTREAM size limit exceeded. ERROR\0', 'stream: OK\0extra',
  'stream: OK\0stream: Eicar FOUND\0', 'stream: Eicar\nFORGED FOUND\0', 'stream: Eicar FOUND\0\n',
  Buffer.from([0xff, 0x00])]) {
  test(`malformed/error/disconnect reply fails closed: ${JSON.stringify(reply)}`, async t => {
    const fake = await daemon(t, socket => socket.end(reply));
    assert.equal((await createClamAvDocumentScanner(fake.options)(input())).status, 'unavailable');
  });
}

test('reply exceeding its byte budget fails before waiting for EOF', async t => {
  const fake = await daemon(t, socket => socket.write('x'.repeat(33)));
  assert.deepEqual(await createClamAvDocumentScanner({...fake.options, maxReplyBytes: 32})(input()),
    {status: 'unavailable', reason: 'reply_too_large'});
});

test('total deadline bounds silence and a slow trickle; no clean without EOF', async t => {
  for (const mode of ['silent', 'trickle', 'no_eof']) {
    const fake = await daemon(t, socket => {
      if (mode === 'trickle') {
        const timer = setInterval(() => socket.write('s'), 10);
        socket.on('close', () => clearInterval(timer));
      }
      if (mode === 'no_eof') socket.write('stream: OK\0');
    });
    const start = performance.now();
    assert.deepEqual(await createClamAvDocumentScanner({...fake.options, timeoutMs: 80})(input()),
      {status: 'unavailable', reason: 'timeout'});
    assert.ok(performance.now() - start < 1500);
  }
});

test('AbortSignal cancels active scans and pre-aborted scans never connect', async t => {
  const controller = new AbortController();
  const fake = await daemon(t, () => controller.abort());
  const scan = createClamAvDocumentScanner(fake.options);
  assert.deepEqual(await scan({...input(), signal: controller.signal}), {status: 'unavailable', reason: 'aborted'});
  const count = fake.connections();
  assert.equal((await scan({...input(), signal: controller.signal})).reason, 'aborted');
  assert.equal(fake.connections(), count);
});

test('disconnect while uploading and missing Unix socket are unavailable', async t => {
  const fake = await daemon(t, () => {}, {onConnect: socket => socket.destroy()});
  assert.equal((await createClamAvDocumentScanner(fake.options)(input(Buffer.alloc(1048576)))).status, 'unavailable');
  const directory = await mkdtemp(join(tmpdir(), 'clam-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  assert.equal((await createClamAvDocumentScanner({socketPath: join(directory, 'absent')})(input())).status, 'unavailable');
});

// VERSION carries the signature database date in ctime form, without a time zone.
function versionReply(ageDays = 0) {
  const at = new Date(Date.now() - ageDays * 86400000);
  const [day, , month] = at.toUTCString().replace(',', '').split(' ');
  const pad = value => String(value).padStart(2, '0');
  return `ClamAV 1.4.2/27500/${day} ${month} ${String(at.getUTCDate()).padStart(2, ' ')} `
    + `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:${pad(at.getUTCSeconds())} ${at.getUTCFullYear()}\0`;
}

async function commandDaemon(t, replies) {
  const sockets = new Set();
  const commands = [];
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', data => {
      const command = data.toString();
      commands.push(command);
      const reply = replies[command];
      if (reply !== null) socket.end(reply ?? 'UNKNOWN COMMAND\0');
    });
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen({host: '127.0.0.1', port: 0}, resolve));
  return {options: {host: '127.0.0.1', port: server.address().port}, commands};
}

const probeOf = options => createClamAvDocumentScanner(options).probe();

test('probe is ready only for an exact PONG and signatures no older than three days', async t => {
  for (const age of [-2 / 1440, 0, 2.9]) {
    const fake = await commandDaemon(t, {'zPING\0': 'PONG\0', 'zVERSION\0': versionReply(age)});
    assert.deepEqual(await probeOf(fake.options), {status: 'ready'});
    assert.deepEqual(fake.commands.sort(), ['zPING\0', 'zVERSION\0']);
  }
});

test('probe refuses stale, future or garbled answers', async t => {
  const good = versionReply();
  for (const [ping, version, reason] of [
    ['PONG\0', versionReply(3.1), 'stale_signatures'],
    ['PONG\0', versionReply(-2), 'invalid_reply'],
    ['PONG\0', versionReply(-10 / 1440), 'invalid_reply'],
    ['PONG\0', 'ClamAV 1.4.2\0', 'invalid_reply'],
    ['PONG\0', good.slice(0, -1), 'invalid_reply'],
    ['PONG\0', good + 'extra', 'invalid_reply'],
    ['PONG\0', good.replace('ClamAV', 'OtherAV'), 'invalid_reply'],
    ['PONG\0', 'ClamAV 1.4.2/27500/Mon Feb 30 10:00:00 2026\0', 'invalid_reply'],
    ['PONG', good, 'invalid_reply'],
    ['PONG\0PONG\0', good, 'invalid_reply'],
    ['', good, 'invalid_reply'],
  ]) {
    const fake = await commandDaemon(t, {'zPING\0': ping, 'zVERSION\0': version});
    assert.deepEqual(await probeOf(fake.options), {status: 'unavailable', reason}, JSON.stringify([ping, version]));
  }
});

test('probe bounds a silent daemon, and reports a missing or unconfigured one', async t => {
  const silent = await commandDaemon(t, {'zPING\0': null, 'zVERSION\0': null});
  const start = performance.now();
  assert.deepEqual(await probeOf({...silent.options, timeoutMs: 80}), {status: 'unavailable', reason: 'timeout'});
  assert.ok(performance.now() - start < 1500);
  const directory = await mkdtemp(join(tmpdir(), 'clam-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  assert.equal((await probeOf({socketPath: join(directory, 'absent')})).status, 'unavailable');
  assert.deepEqual(await probeOf({}), {status: 'unavailable', reason: 'not_configured'});
});

function healthFixture(status = 'ready') {
  const f = {status, reason: undefined, probes: 0, now: 0, hold: null, verdict: 'clean', starts: [], lines: []};
  const scanDocument = async () => {
    if (f.verdict === 'throw') throw new Error('gone');
    return {status: f.verdict};
  };
  scanDocument.probe = async () => {
    f.probes++;
    f.starts.push(f.now);
    const answer = {status: f.status, reason: f.reason};
    await f.hold;
    return answer;
  };
  f.health = createScannerHealth(scanDocument, {clock: () => f.now, wait: async ms => { f.now += ms; }, log: line => f.lines.push(line)});
  f.failScan = async (verdict = 'unavailable') => {
    f.verdict = verdict;
    await f.health.scan({}).catch(() => {});
  };
  return f;
}

test('health shares one probe among 50 checks and caches ready for 60 seconds, unavailable for 10', async () => {
  const f = healthFixture();
  assert.deepEqual(new Set(await Promise.all(Array.from({length: 50}, () => f.health.available()))), new Set([true]));
  assert.equal(f.probes, 1);
  f.status = 'unavailable';
  f.now = 59999;
  assert.equal(await f.health.available(), true);
  f.now = 60000;
  assert.equal(await f.health.available(), false);
  f.status = 'ready';
  f.now = 69999;
  assert.equal(await f.health.available(), false);
  f.now = 70000;
  assert.equal(await f.health.available(), true);
  assert.equal(f.probes, 3);
});

test('repeated failed scans leave uploads open to others while the probe answers', async () => {
  const f = healthFixture();
  assert.equal(await f.health.available(), true);
  for (const verdict of ['unavailable', 'throw', 'unavailable']) {
    await f.failScan(verdict);
    assert.deepEqual(await Promise.all([f.health.available(), f.health.available()]), [true, true]);
  }
  assert.equal(f.probes, 4);
  assert.deepEqual(f.starts, [0, 1000, 2000, 3000], 're-probes are at least a second apart');
  assert.deepEqual(f.lines, [{level: 'warn', event: 'scanner_scan', code: 'scan_failed'}]);
});

test('a scanner that answers probes but fails scans is logged at most once a minute, by code only', async () => {
  const f = healthFixture();
  const line = {level: 'warn', event: 'scanner_scan', code: 'scan_failed'};
  f.verdict = 'clean';
  await f.health.scan({});
  f.verdict = 'quarantined';
  await f.health.scan({});
  assert.deepEqual(f.lines, []);
  await f.failScan('throw');
  assert.deepEqual(f.lines, [line]);
  f.now = 59999;
  await f.failScan();
  assert.deepEqual(f.lines, [line]);
  f.now = 60000;
  await f.failScan();
  assert.deepEqual(f.lines, [line, line]);
});

test('a failed scan with an unhealthy probe closes the gate', async () => {
  const f = healthFixture();
  assert.equal(await f.health.available(), true);
  f.status = 'unavailable';
  await f.failScan();
  assert.equal(await f.health.available(), false);
  assert.equal(await f.health.available(), false);
  assert.equal(f.probes, 2);
});

test('a probe already in flight when a scan fails cannot reopen the gate', async () => {
  const f = healthFixture();
  let release;
  f.hold = new Promise(resolve => { release = resolve; });
  const early = f.health.available();
  await f.failScan();
  f.status = 'unavailable';
  release();
  assert.equal(await early, false);
  assert.equal(await f.health.available(), false);
  assert.equal(f.probes, 2);
});

test('failures that keep landing during probes end closed instead of probing without end', async () => {
  const f = healthFixture();
  let release, pending;
  const holdNext = () => { f.hold = new Promise(resolve => { release = resolve; }); };
  holdNext();
  pending = f.health.available();
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.failScan();
    const done = release;
    holdNext();
    done();
    await new Promise(setImmediate);
  }
  assert.equal(await pending, false);
  assert.equal(f.probes, 2);
});

test('the gate logs a reason code only when it changes state', async () => {
  const f = healthFixture();
  const check = async (status, reason) => {
    f.status = status; f.reason = reason; f.now += 60000;
    await f.health.available();
  };
  await check('ready');
  assert.deepEqual(f.lines, []);
  for (const [reason, code] of [['stale_signatures', 'stale_signatures'], ['timeout', 'unreachable'],
    ['connection_error', 'unreachable'], ['invalid_reply', 'bad_reply'], ['reply_too_large', 'bad_reply']]) {
    f.lines.length = 0;
    await check('unavailable', reason);
    await check('unavailable', reason);
    assert.deepEqual(f.lines, [{level: 'warn', event: 'scanner_gate', code}]);
    await check('ready');
    await check('ready');
    assert.deepEqual(f.lines.slice(1), [{level: 'info', event: 'scanner_gate', code: 'recovered'}]);
  }
});

test('a scanner without a live probe is never reported available', async () => {
  for (const scanDocument of [null, async () => ({status: 'clean'}),
    Object.assign(async () => {}, {probe: async () => { throw new Error('broken'); }})]) {
    assert.equal(await createScannerHealth(scanDocument).available(), false);
  }
});
