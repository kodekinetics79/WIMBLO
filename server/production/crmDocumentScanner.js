import net from 'node:net';
import {isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';

const MAX_BYTES = 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const ENGINE = 'ClamAV';
const unavailable = reason => ({status: 'unavailable', reason});
const PROBE_MS = 2000;
const MAX_SIGNATURE_AGE_MS = 3 * 86400000;
const MAX_CLOCK_SKEW_MS = 5 * 60000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// "ClamAV <engine>/<database>/<ctime of the signatures>". Without a loaded
// database clamd reports only the engine, which is not ready.
const VERSION_REPLY = /^ClamAV [0-9][0-9A-Za-z.+~-]*\/[1-9]\d*\/(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([ 0123]\d| [1-9]) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d) (\d{4})\x00$/;

// ctime carries no time zone and is read as UTC, so clamd must run in UTC. A daemon
// ahead of UTC makes signatures look younger by its offset: ones newer than the offset
// are refused as future-dated, and the age limit is loosened by the offset. One behind
// UTC makes them look older, which tightens the limit.
function signatureCheck(reply) {
  const match = VERSION_REPLY.exec(reply);
  if (!match) return 'invalid_reply';
  const [, month, day, hour, minute, second, year] = match;
  const at = Date.UTC(Number(year), MONTHS.indexOf(month), Number(day), Number(hour), Number(minute), Number(second));
  const age = Date.now() - at;
  if (new Date(at).getUTCDate() !== Number(day) || age < -MAX_CLOCK_SKEW_MS) return 'invalid_reply';
  return age > MAX_SIGNATURE_AGE_MS ? 'stale_signatures' : null;
}

function boundedInteger(value, fallback, maximum, name) {
  const result = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) {
    throw new TypeError(`Invalid ClamAV ${name}.`);
  }
  return result;
}

/**
 * Server-owned configuration only. Choose socketPath (absolute Unix socket) OR
 * host ('127.0.0.1' / '::1') plus port (1..65535), never DNS or remote TCP.
 * Defaults / ceilings: maxBytes 1 MiB / 1 MiB, timeoutMs 5000 / 30000,
 * maxReplyBytes 4096 / 8192. No endpoint returns an unavailable callback.
 *
 * Returns async scanDocument({bytes: Buffer, contentType, sha256, signal?}).
 * Success: {status: 'clean'|'quarantined', sha256, engine: 'ClamAV'}.
 * Failure: {status: 'unavailable', reason}. Configuration errors throw TypeError.
 * contentType never bypasses scanning. Engine identifies the protocol adapter,
 * not an attested daemon version or signature-database freshness receipt.
 * The caller's bytes are copied before use and never changed.
 * scanDocument.probe() asks clamd PING and VERSION within 2 s (less if timeoutMs
 * is lower) and returns {status: 'ready'} only when signatures are at most 3 days
 * old, else {status: 'unavailable', reason}.
 * This adapter classifies bytes; storage/quarantine custody belongs to the caller.
 */
export function createClamAvDocumentScanner(options = {}) {
  const keys = ['socketPath', 'host', 'port', 'timeoutMs', 'maxBytes', 'maxReplyBytes'];
  if (!options || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some(key => !keys.includes(key))) {
    throw new TypeError('Invalid ClamAV configuration.');
  }
  const {socketPath, host, port} = options;
  const timeoutMs = boundedInteger(options.timeoutMs, 5000, 30000, 'timeoutMs');
  const maxBytes = boundedInteger(options.maxBytes, MAX_BYTES, MAX_BYTES, 'maxBytes');
  const maxReplyBytes = boundedInteger(options.maxReplyBytes, 4096, 8192, 'maxReplyBytes');
  let endpoint = null;
  if (socketPath !== undefined) {
    if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || socketPath.includes('\0')
        || host !== undefined || port !== undefined) {
      throw new TypeError('ClamAV requires an absolute Unix socket path or loopback TCP.');
    }
    endpoint = {path: socketPath};
  } else if (host !== undefined || port !== undefined) {
    if (!['127.0.0.1', '::1'].includes(host)) throw new TypeError('ClamAV TCP must use a literal loopback address.');
    endpoint = {host, port: boundedInteger(port, undefined, 65535, 'port')};
  }

  // One command per connection: clamd answers once and closes.
  function ask(command, signal) {
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      let reply = Buffer.alloc(0);
      const fail = reason => {
        signal.removeEventListener('abort', abort);
        socket.destroy();
        reject(new Error(reason));
      };
      const abort = () => fail('timeout');
      signal.addEventListener('abort', abort, {once: true});
      socket.on('error', () => fail('connection_error'));
      socket.on('close', () => fail('disconnected'));
      socket.on('data', data => {
        if (reply.length + data.length > maxReplyBytes) return fail('reply_too_large');
        reply = Buffer.concat([reply, data]);
      });
      socket.on('end', () => {
        signal.removeEventListener('abort', abort);
        socket.destroy();
        resolve(reply.toString('latin1'));
      });
      socket.on('connect', () => socket.write(command));
      try {
        socket.connect(endpoint);
      } catch {
        fail('connection_error');
      }
    });
  }

  async function probe() {
    if (!endpoint) return unavailable('not_configured');
    const signal = AbortSignal.timeout(Math.min(timeoutMs, PROBE_MS));
    try {
      const [pong, version] = await Promise.all([ask('zPING\0', signal), ask('zVERSION\0', signal)]);
      const reason = pong === 'PONG\0' ? signatureCheck(version) : 'invalid_reply';
      return reason ? unavailable(reason) : {status: 'ready'};
    } catch (error) {
      return unavailable(error.message);
    }
  }

  async function scanDocument(input) {
    if (!endpoint) return unavailable('not_configured');
    const {bytes, sha256, signal} = input ?? {};
    if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > maxBytes
        || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)
        || (signal !== undefined && !(signal instanceof AbortSignal))) {
      return unavailable('invalid_input');
    }
    if (signal?.aborted) return unavailable('aborted');
    // Own an immutable-for-this-request snapshot before the first async boundary.
    const payload = Buffer.from(bytes);
    if (createHash('sha256').update(payload).digest('hex') !== sha256) return unavailable('sha_mismatch');

    return new Promise(resolve => {
      const socket = new net.Socket();
      let settled = false;
      let uploaded = false;
      let reply = Buffer.alloc(0);
      // A wall-clock deadline, not an idle timeout that trickled traffic resets.
      const timer = setTimeout(() => finish(unavailable('timeout')), timeoutMs);
      const abort = () => finish(unavailable('aborted'));
      function finish(result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        socket.destroy();
        resolve(result);
      }
      signal?.addEventListener('abort', abort, {once: true});
      socket.on('error', () => finish(unavailable('connection_error')));
      socket.on('close', () => finish(unavailable('disconnected')));
      socket.on('data', data => {
        if (settled) return;
        if (!uploaded) return finish(unavailable('premature_reply'));
        if (reply.length + data.length > maxReplyBytes) return finish(unavailable('reply_too_large'));
        reply = Buffer.concat([reply, data]);
      });
      socket.on('end', () => {
        if (!uploaded) return finish(unavailable('disconnected'));
        // One exact NUL-terminated reply, followed by EOF. Never accept a clean
        // prefix with trailing messages, truncated framing, ERROR, or unknown text.
        const response = reply.toString('latin1');
        let status;
        if (response === 'stream: OK\0') status = 'clean';
        else if (/^stream: [!-~][ -~]* FOUND\x00$/.test(response)) status = 'quarantined';
        else return finish(unavailable('invalid_reply'));
        finish({status, sha256, engine: ENGINE});
      });
      socket.on('connect', () => {
        // Write only one bounded frame at a time. Waiting for write completion
        // keeps the queue bounded even when the daemon stops reading.
        let offset = 0;
        function write(frame, next) {
          if (settled) return;
          socket.write(frame, error => {
            if (settled) return;
            if (error) return finish(unavailable('connection_error'));
            next();
          });
        }
        function sendChunk() {
          if (offset === payload.length) {
            write(Buffer.alloc(4), () => { uploaded = true; });
            return;
          }
          const length = Math.min(CHUNK_BYTES, payload.length - offset);
          const frame = Buffer.allocUnsafe(4 + length);
          frame.writeUInt32BE(length, 0);
          payload.copy(frame, 4, offset, offset + length);
          offset += length;
          write(frame, sendChunk);
        }
        write(Buffer.from('zINSTREAM\0'), sendChunk);
      });
      try {
        socket.connect(endpoint);
      } catch {
        finish(unavailable('connection_error'));
      }
    });
  }
  scanDocument.probe = probe;
  return scanDocument;
}
