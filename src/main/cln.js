'use strict';
// Minimal Core Lightning (SeqLN) JSON-RPC client over the lightning-rpc unix
// socket. No auth, no deps — for a desktop app driving a LOCAL SeqLN node.
// Mirrors the transport seqdex's clnLNLeg uses (unix socket, one object per
// request, HTML escaping OFF so params like "->" aren't mangled).
const net = require('net');
const { StringDecoder } = require('string_decoder');

const MAX_RPC_BYTES = 32 * 1024 * 1024;
const METHOD_RE = /^[a-zA-Z0-9_-]+$/;
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER);

const HAS_REVIVER_SOURCE = (() => {
  let ok = false;
  try {
    JSON.parse('1', (_k, _v, ctx) => { ok = Boolean(ctx && ctx.source === '1'); });
  } catch {}
  return ok;
})();

// Fallback lexical pre-pass for runtimes without V8 JSON.parse reviver `ctx.source`:
// wraps bare JSON integer literals outside `[-2^53 + 1, 2^53 - 1]` in quotes so
// JSON.parse preserves their exact decimal digits instead of rounding to float64.
function quoteUnsafeJsonIntegers(raw) {
  const s = String(raw);
  let out = '';
  let last = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === 0x5c) esc = true;
      else if (c === 0x22) inStr = false;
      continue;
    }
    if (c === 0x22) {
      inStr = true;
      continue;
    }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      const start = i;
      let j = c === 0x2d ? i + 1 : i;
      while (j < s.length && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x39) j++;
      const next = j < s.length ? s.charCodeAt(j) : 0;
      // Float or exponent literal: scan past the rest of the number token unchanged.
      if (next === 0x2e || next === 0x65 || next === 0x45) {
        j++;
        while (j < s.length) {
          const nc = s.charCodeAt(j);
          if ((nc >= 0x30 && nc <= 0x39) || nc === 0x2b || nc === 0x2d || nc === 0x65 || nc === 0x45 || nc === 0x2e) j++;
          else break;
        }
        i = j - 1;
        continue;
      }
      const digitsLen = j - (c === 0x2d ? start + 1 : start);
      if (digitsLen >= 16) {
        const tok = s.slice(start, j);
        try {
          const big = BigInt(tok);
          if (big > MAX_SAFE_BIG || big < MIN_SAFE_BIG) {
            out += s.slice(last, start) + '"' + tok + '"';
            last = j;
          }
        } catch {}
      }
      i = j - 1;
    }
  }
  return last === 0 ? s : out + s.slice(last);
}

// Parse JSON while converting integer literals outside IEEE-754 safe integer
// range into exact decimal strings so 64-bit msat/atom fields never lose low bits.
function parseJsonPreservingLargeInts(raw) {
  if (HAS_REVIVER_SOURCE) {
    return JSON.parse(raw, (_k, val, ctx) => {
      if (
        typeof val === 'number' &&
        !Number.isSafeInteger(val) &&
        ctx &&
        typeof ctx.source === 'string' &&
        /^-?[0-9]+$/.test(ctx.source)
      ) {
        return ctx.source;
      }
      return val;
    });
  }
  return JSON.parse(quoteUnsafeJsonIntegers(raw));
}

// Incremental O(N) top-level JSON object stream parser with lossless multi-byte
// UTF-8 chunk decoding and a strict per-message / unframed-stream byte cap.
function createJSONObjectParser(maxBytes = MAX_RPC_BYTES) {
  const decoder = new StringDecoder('utf8');
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : Infinity;
  const parts = [];
  let depth = 0;
  let inStr = false;
  let esc = false;
  let curBytes = 0;
  let idleBytes = 0;

  return {
    push(chunk) {
      const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      const objects = [];
      let segStart = depth > 0 ? 0 : -1;
      let idleStart = depth === 0 ? 0 : -1;

      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (inStr) {
          if (esc) esc = false;
          else if (c === 0x5c) esc = true;       // \
          else if (c === 0x22) inStr = false;    // "
          continue;
        }
        if (c === 0x22) {                        // "
          if (depth > 0) inStr = true;
          continue;
        }
        if (c === 0x7b) {                        // {
          if (depth === 0) {
            if (idleStart >= 0 && i > idleStart) {
              idleBytes += Buffer.byteLength(text.slice(idleStart, i), 'utf8');
              if (idleBytes > limit) throw new Error(`RPC stream exceeded ${limit} bytes`);
            }
            segStart = i;
            curBytes = 0;
            idleBytes = 0;
            idleStart = -1;
          }
          depth++;
        } else if (c === 0x7d && depth > 0) {    // }
          depth--;
          if (depth === 0) {
            const slice = text.slice(segStart, i + 1);
            curBytes += Buffer.byteLength(slice, 'utf8');
            if (curBytes > limit) throw new Error(`RPC response exceeded ${limit} bytes`);
            if (parts.length === 0) {
              objects.push(slice);
            } else {
              parts.push(slice);
              objects.push(parts.join(''));
              parts.length = 0;
            }
            segStart = -1;
            curBytes = 0;
            idleStart = i + 1;
          }
        }
      }

      if (depth > 0 && segStart >= 0) {
        const tail = text.slice(segStart);
        if (tail.length > 0) {
          curBytes += Buffer.byteLength(tail, 'utf8');
          if (curBytes > limit) throw new Error(`RPC response exceeded ${limit} bytes`);
          parts.push(tail);
        }
      } else if (depth === 0) {
        if (idleStart >= 0 && idleStart < text.length) {
          idleBytes += Buffer.byteLength(text.slice(idleStart), 'utf8');
        }
        // Account for incomplete multi-byte UTF-8 bytes buffered inside StringDecoder.
        if (idleBytes > limit) throw new Error(`RPC stream exceeded ${limit} bytes`);
      }

      return objects;
    },
    rest() {
      return depth === 0 ? '' : parts.join('');
    },
  };
}

// Pull complete top-level JSON objects out of a single string/buffer snapshot.
// Kept for direct one-shot callers; returns { objects: [...], rest: '<remainder>' }.
function extractJSONObjects(buf) {
  const parser = createJSONObjectParser(Infinity);
  const objects = parser.push(buf);
  return { objects, rest: parser.rest() };
}

let idCounter = 0;

// call(socketPath, method, params, timeoutMs, opts) -> Promise<result>
function call(socketPath, method, params = {}, timeoutMs = 120000, opts = {}) {
  return new Promise((resolve, reject) => {
    if (typeof method !== 'string' || !METHOD_RE.test(method)) {
      return reject(new Error(`invalid RPC method: ${String(method)}`));
    }
    const maxBytes = opts && Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_RPC_BYTES;
    const parser = createJSONObjectParser(maxBytes);
    const id = `fulmen-${++idCounter}`;
    let settled = false;
    const conn = net.createConnection(socketPath);
    const done = (fn, arg) => { if (!settled) { settled = true; clearTimeout(timer); conn.destroy(); fn(arg); } };
    const timer = setTimeout(() => done(reject, new Error(`${method}: timeout after ${timeoutMs}ms`)), timeoutMs);

    conn.on('error', (e) => done(reject, new Error(`${method}: ${e.message}`)));
    conn.on('connect', () => {
      // SetEscapeHTML(false) equivalent: JSON.stringify does not escape <>&.
      conn.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n\n');
    });
    conn.on('data', (d) => {
      let objects;
      try { objects = parser.push(d); }
      catch (e) { return done(reject, new Error(`${method}: ${e.message}`)); }
      for (const raw of objects) {
        let msg;
        try { msg = parseJsonPreservingLargeInts(raw); } catch { continue; }
        if (msg.id === undefined || msg.id === null) continue; // notification
        if (String(msg.id) !== id) continue;
        if (msg.error) return done(reject, new Error(`${method}: ${msg.error.message || JSON.stringify(msg.error)}`));
        return done(resolve, msg.result);
      }
    });
    conn.on('close', () => { if (!settled) done(reject, new Error(`${method}: connection closed before reply`)); });
  });
}

// A tiny handle bound to one socket path.
class CLN {
  constructor(socketPath) { this.socketPath = socketPath; }
  call(method, params, timeoutMs, opts) { return call(this.socketPath, method, params, timeoutMs, opts); }
}

module.exports = {
  CLN,
  call,
  extractJSONObjects,
  createJSONObjectParser,
  parseJsonPreservingLargeInts,
  quoteUnsafeJsonIntegers,
  MAX_RPC_BYTES,
};

// Standalone smoke test: node src/main/cln.js <socketPath>
if (require.main === module) {
  const sock = process.argv[2] || process.env.FULMEN_SOCK;
  if (!sock) { console.error('usage: node cln.js <lightning-rpc socket path>'); process.exit(2); }
  (async () => {
    try {
      const info = await call(sock, 'getinfo', {});
      console.log('getinfo OK:', { id: info.id, alias: info.alias, version: info.version, blockheight: info.blockheight, peers: info.num_peers });
      const funds = await call(sock, 'listfunds', {});
      console.log('listfunds OK:', { outputs: (funds.outputs || []).length, channels: (funds.channels || []).length });
      process.exit(0);
    } catch (e) { console.error('SMOKE FAIL:', e.message); process.exit(1); }
  })();
}
