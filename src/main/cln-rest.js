'use strict';
// clnrest transport: talk to a SeqLN node over its clnrest plugin (HTTP/HTTPS +
// rune auth) instead of the local unix socket. This is the transport for a
// REMOTE node and for Windows (where SeqLN runs inside WSL2 and is reached over
// localhost TCP, since cross-boundary unix sockets are unreliable).
//
// clnrest exposes each RPC method at POST /v1/<method> with a `Rune` header and
// the params as a JSON body. HTTPS connections verify the server certificate
// by default; self-signed clnrest nodes authenticate via an explicit CA PEM
// (`caCert` / `caCertPath`), a pinned SHA-256 leaf certificate fingerprint
// (`certFingerprint`), or a strictly local loopback node's `ca.pem` in
// `lightningDir`.
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parseJsonPreservingLargeInts } = require('./cln');

const MAX_REST_BYTES = 32 * 1024 * 1024;
const METHOD_RE = /^[a-zA-Z0-9_-]+$/;

function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === 'localhost';
}

// Normalize a SHA-256 certificate fingerprint ("SHA256:AA:BB:..." or 64 hex chars)
// to lowercase 64-char hex, or throw if malformed.
function normalizeFingerprint(fp) {
  if (fp == null || fp === '') return '';
  const cleaned = String(fp).trim().replace(/^sha-?256:/i, '').replace(/[:\s]/g, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleaned)) {
    throw new Error('invalid TLS certificate SHA-256 fingerprint (expected 64 hex digits)');
  }
  return cleaned;
}

function resolveLocalManagedCa(conn, host) {
  if (!conn || !conn.lightningDir || !isLoopbackHost(host)) return undefined;
  const cands = [];
  if (conn.network && /^[a-z0-9-]+$/.test(String(conn.network))) {
    cands.push(path.join(conn.lightningDir, String(conn.network), 'ca.pem'));
  }
  cands.push(path.join(conn.lightningDir, 'ca.pem'));
  for (const p of cands) {
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
    } catch {}
  }
  return undefined;
}

function resolveTlsOptions(conn, host) {
  const pinnedFp = normalizeFingerprint(conn.certFingerprint);
  let ca;
  if (conn.caCert) {
    ca = conn.caCert;
  } else if (conn.caCertPath) {
    const p = String(conn.caCertPath).trim();
    if (/[\r\n\0]/.test(p)) throw new Error('invalid CA certificate path');
    ca = fs.readFileSync(p, 'utf8');
  } else {
    ca = resolveLocalManagedCa(conn, host);
  }
  return { ca, pinnedFp };
}

// restCall(conn, method, params, timeoutMs) -> Promise<result>
// conn = { host, port, protocol: 'http'|'https', rune, caCert?, caCertPath?, certFingerprint?, lightningDir?, network?, maxBytes? }
function restCall(conn, method, params = {}, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => { if (!settled) { settled = true; fn(val); } };

    if (!conn || typeof conn !== 'object') return finish(reject, new Error('missing connection settings'));
    if (typeof method !== 'string' || !METHOD_RE.test(method)) {
      return finish(reject, new Error(`invalid RPC method: ${String(method)}`));
    }
    const host = String(conn.host || '127.0.0.1').trim();
    if (!host || /[\x00-\x20\x7f]/.test(host)) {
      return finish(reject, new Error(`${method}: invalid host`));
    }
    const port = Number(conn.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return finish(reject, new Error(`${method}: invalid port`));
    }
    const rune = String(conn.rune || '');
    if (/[\r\n\0]/.test(rune)) {
      return finish(reject, new Error(`${method}: invalid rune header value`));
    }
    const maxBytes = Number.isInteger(conn.maxBytes) && conn.maxBytes > 0 ? conn.maxBytes : MAX_REST_BYTES;
    const proto = conn.protocol === 'http' ? 'http' : 'https';
    const lib = proto === 'http' ? http : https;

    let ca, pinnedFp = '';
    if (proto === 'https') {
      try {
        ({ ca, pinnedFp } = resolveTlsOptions(conn, host));
      } catch (e) {
        return finish(reject, new Error(`${method}: ${e.message}`));
      }
    }

    const body = JSON.stringify(params || {});
    const reqOpts = {
      host,
      port,
      method: 'POST',
      path: '/v1/' + method,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Rune': rune,
      },
      timeout: timeoutMs,
    };

    if (proto === 'https') {
      reqOpts.agent = false;
      if (ca) reqOpts.ca = ca;
      // Enforce full certificate chain + hostname verification by default and whenever
      // a CA certificate is supplied. Only defer OpenSSL chain validation when the
      // caller pinned an explicit leaf SHA-256 fingerprint without a CA, in which case
      // no HTTP bytes (including the Rune header) are sent until secureConnect verifies
      // the peer certificate's SHA-256 digest in constant time.
      reqOpts.rejectUnauthorized = pinnedFp && !ca ? false : true;
    }

    const req = lib.request(reqOpts, (res) => {
      const chunks = [];
      let totalBytes = 0;
      res.on('data', (c) => {
        if (settled) return;
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          req.destroy();
          res.destroy();
          return finish(reject, new Error(`${method}: response exceeded ${maxBytes} bytes`));
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        if (settled) return;
        const data = Buffer.concat(chunks, totalBytes).toString('utf8');
        let j;
        try { j = data ? parseJsonPreservingLargeInts(data) : {}; }
        catch { return finish(reject, new Error(`${method}: non-JSON reply (HTTP ${res.statusCode}): ${data.slice(0, 200)}`)); }
        // clnrest returns the method result directly on success; errors carry a
        // {code, message} (JSON-RPC-ish) and/or a >=400 status.
        if (res.statusCode >= 400 || (j && (j.error || (j.code && j.message)))) {
          const msg = (j && (j.message || (j.error && j.error.message) || j.error)) || `HTTP ${res.statusCode}`;
          return finish(reject, new Error(`${method}: ${msg}`));
        }
        finish(resolve, j);
      });
      res.on('error', (e) => finish(reject, new Error(`${method}: ${e.message}`)));
    });

    req.on('error', (e) => finish(reject, new Error(`${method}: ${e.message}`)));
    req.on('timeout', () => { req.destroy(new Error(`timeout after ${timeoutMs}ms`)); });

    if (proto === 'https' && pinnedFp) {
      req.on('socket', (sock) => {
        const verifyAndSend = () => {
          const peer = typeof sock.getPeerCertificate === 'function' ? sock.getPeerCertificate() : null;
          const actual = peer && peer.raw && peer.raw.length
            ? crypto.createHash('sha256').update(peer.raw).digest('hex')
            : '';
          const ok = actual.length === 64 &&
            crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(pinnedFp, 'hex'));
          if (!ok) {
            req.destroy(new Error('TLS certificate fingerprint mismatch'));
            return;
          }
          req.end(body);
        };
        if (sock.secureConnecting === false) verifyAndSend();
        else sock.once('secureConnect', verifyAndSend);
      });
    } else {
      req.end(body);
    }
  });
}

class RestCLN {
  constructor(conn) { this.conn = conn; }
  call(method, params, timeoutMs) { return restCall(this.conn, method, params, timeoutMs); }
}

module.exports = {
  RestCLN,
  restCall,
  normalizeFingerprint,
  isLoopbackHost,
  resolveTlsOptions,
  MAX_REST_BYTES,
};

// Smoke test: node cln-rest.js <host> <port> <protocol> <rune> [caCertPath|sha256Fingerprint]
if (require.main === module) {
  const [, , host, port, protocol, rune, trust] = process.argv;
  if (!port) { console.error('usage: node cln-rest.js <host> <port> <http|https> <rune> [caCertPath|sha256Fingerprint]'); process.exit(2); }
  const conn = { host, port: Number(port), protocol, rune };
  if (trust) {
    if (/^(sha-?256:)?[0-9a-fA-F:]{64,95}$/.test(trust) && !fs.existsSync(trust)) conn.certFingerprint = trust;
    else conn.caCertPath = trust;
  }
  restCall(conn, 'getinfo', {})
    .then((info) => { console.log('clnrest getinfo OK:', { id: info.id, alias: info.alias, version: info.version, blockheight: info.blockheight }); process.exit(0); })
    .catch((e) => { console.error('clnrest SMOKE FAIL:', e.message); process.exit(1); });
}
