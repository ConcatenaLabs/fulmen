'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { execFileSync, spawnSync } = require('node:child_process');

const { restCall, normalizeFingerprint, resolveTlsOptions } = require('../src/main/cln-rest.js');
const {
  call,
  extractJSONObjects,
  createJSONObjectParser,
  parseJsonPreservingLargeInts,
  quoteUnsafeJsonIntegers,
} = require('../src/main/cln.js');
const { parseMsat, fmtAtoms } = require('../src/renderer/payplan.js');
const {
  NodeManager,
  renderConfig,
  writeSecretFile,
  parseProcNetRouteGateway,
} = require('../src/main/node.js');
const {
  ALLOWED_RPC_METHODS,
  assertAllowedRpcMethod,
  applyNodeSettingsPatch,
  sanitizeTransport,
  sanitizeSocketPath,
  validateRevealPath,
  hardenWebContents,
  backendRpc,
  defaultNodeEntry,
} = require('../src/main/main.js');

function findOpenSSL() {
  if (process.platform === 'win32') {
    const cands = [
      'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
      'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
      'C:\\Program Files\\OpenSSL-Win64\\bin\\openssl.exe',
      'C:\\Program Files\\OpenSSL\\bin\\openssl.exe',
    ];
    for (const c of cands) { if (fs.existsSync(c)) return c; }
  }
  return 'openssl';
}

function findGitBash() {
  if (process.platform === 'win32') {
    const cands = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    ];
    for (const c of cands) { if (fs.existsSync(c)) return c; }
    return null;
  }
  return 'bash';
}

function generateCertSet(dir) {
  const opensslBin = findOpenSSL();
  // 1. CA certificate + server certificate signed by CA with SAN IP:127.0.0.1, DNS:localhost
  const caKey = path.join(dir, 'ca-key.pem');
  const caPem = path.join(dir, 'ca.pem');
  execFileSync(opensslBin, [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', caKey, '-out', caPem, '-days', '1',
    '-subj', '/CN=Local Test CA',
  ], { stdio: 'ignore' });

  const srvKey = path.join(dir, 'server-key.pem');
  const srvCsr = path.join(dir, 'server.csr');
  const srvPem = path.join(dir, 'server.pem');
  const extFile = path.join(dir, 'ext.cnf');
  fs.writeFileSync(extFile, 'subjectAltName=IP:127.0.0.1,DNS:localhost\n');
  execFileSync(opensslBin, [
    'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', srvKey, '-out', srvCsr, '-subj', '/CN=localhost',
  ], { stdio: 'ignore' });
  execFileSync(opensslBin, [
    'x509', '-req', '-in', srvCsr, '-CA', caPem, '-CAkey', caKey, '-CAcreateserial',
    '-out', srvPem, '-days', '1', '-extfile', extFile,
  ], { stdio: 'ignore' });

  // 2. Unrelated self-signed MITM certificate
  const mitmKey = path.join(dir, 'mitm-key.pem');
  const mitmCsr = path.join(dir, 'mitm.csr');
  const mitmPem = path.join(dir, 'mitm.pem');
  execFileSync(opensslBin, [
    'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', mitmKey, '-out', mitmCsr, '-subj', '/CN=localhost',
  ], { stdio: 'ignore' });
  execFileSync(opensslBin, [
    'x509', '-req', '-in', mitmCsr, '-signkey', mitmKey,
    '-out', mitmPem, '-days', '1', '-extfile', extFile,
  ], { stdio: 'ignore' });

  const srvCert = fs.readFileSync(srvPem);
  const srvX509 = new crypto.X509Certificate(srvCert);

  return {
    caPemPath: caPem,
    caPem: fs.readFileSync(caPem, 'utf8'),
    server: {
      key: fs.readFileSync(srvKey),
      cert: srvCert,
      fpColon: srvX509.fingerprint256,
      fpHex: srvX509.fingerprint256.replace(/:/g, '').toLowerCase(),
    },
    mitm: {
      key: fs.readFileSync(mitmKey),
      cert: fs.readFileSync(mitmPem),
    },
  };
}

function listenServer(srv, host = '127.0.0.1') {
  return new Promise((resolve) => srv.listen(0, host, () => resolve(srv.address().port)));
}

function closeServer(srv) {
  return new Promise((resolve) => srv.close(() => resolve()));
}

// --- 1. TLS verification, CA/fingerprint pinning & 0o600 secret permissions ---

test('clnrest HTTPS enforces TLS verification by default and never leaks Rune to untrusted/MITM peers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulmen-tls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const certs = generateCertSet(dir);

  // Raw TLS MITM server records every decrypted application byte sent by the client.
  let mitmBytes = 0;
  const rawMitm = tls.createServer({ key: certs.mitm.key, cert: certs.mitm.cert }, (sock) => {
    sock.on('data', (chunk) => { mitmBytes += chunk.length; });
  });
  const mitmPort = await listenServer(rawMitm);
  t.after(() => closeServer(rawMitm));

  // Default HTTPS (no CA, no pin): rejects self-signed server and sends zero application bytes.
  await assert.rejects(
    () => restCall({ host: '127.0.0.1', port: mitmPort, protocol: 'https', rune: 'SECRET_RUNE_1' }, 'getinfo'),
    /self[- ]signed|unable to verify|certificate/i
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(mitmBytes, 0, 'Default TLS rejection must leak zero bytes');

  // CA-pinned HTTPS: rejects MITM cert and sends zero application bytes.
  await assert.rejects(
    () => restCall({ host: '127.0.0.1', port: mitmPort, protocol: 'https', rune: 'SECRET_RUNE_2', caCert: certs.caPem }, 'getinfo'),
    /self[- ]signed|unable to verify|certificate/i
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(mitmBytes, 0, 'CA-pinned rejection must leak zero bytes');

  // Fingerprint-pinned HTTPS: rejects MITM cert BEFORE writing HTTP headers/Rune!
  await assert.rejects(
    () => restCall({ host: '127.0.0.1', port: mitmPort, protocol: 'https', rune: 'SECRET_RUNE_3', certFingerprint: certs.server.fpHex }, 'getinfo'),
    /fingerprint mismatch/i
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(mitmBytes, 0, 'Fingerprint mismatch must abort before writing Rune header');

  // Legitimate HTTPS clnrest server signed by CA.
  const legit = https.createServer({ key: certs.server.key, cert: certs.server.cert }, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: '02abc', runeSeen: req.headers.rune, path: req.url }));
  });
  const legitPort = await listenServer(legit);
  t.after(() => closeServer(legit));

  // Without CA or fingerprint, even legit self-CA cert is rejected.
  await assert.rejects(
    () => restCall({ host: '127.0.0.1', port: legitPort, protocol: 'https', rune: 'R' }, 'getinfo')
  );

  // Succeeds with explicit caCertPath.
  const rCa = await restCall({
    host: '127.0.0.1', port: legitPort, protocol: 'https', rune: 'VALID_RUNE', caCertPath: certs.caPemPath,
  }, 'getinfo');
  assert.strictEqual(rCa.runeSeen, 'VALID_RUNE');
  assert.strictEqual(rCa.path, '/v1/getinfo');

  // Succeeds with colon-prefixed SHA256:AA:BB:... leaf fingerprint (no CA needed).
  const rFp = await restCall({
    host: '127.0.0.1', port: legitPort, protocol: 'https', rune: 'PINNED_RUNE',
    certFingerprint: 'SHA256:' + certs.server.fpColon,
  }, 'getinfo');
  assert.strictEqual(rFp.runeSeen, 'PINNED_RUNE');

  // Succeeds with strictly local managed 127.0.0.1 lightningDir/<network>/ca.pem,
  // and refuses to apply lightningDir CA to a non-loopback hostname.
  const lnDir = path.join(dir, 'ln');
  fs.mkdirSync(path.join(lnDir, 'sequentia-testnet'), { recursive: true });
  fs.writeFileSync(path.join(lnDir, 'sequentia-testnet', 'ca.pem'), certs.caPem);

  const rLocal = await restCall({
    host: '127.0.0.1', port: legitPort, protocol: 'https', rune: 'LOCAL_RUNE',
    lightningDir: lnDir, network: 'sequentia-testnet',
  }, 'getinfo');
  assert.strictEqual(rLocal.runeSeen, 'LOCAL_RUNE');
  assert.strictEqual(
    resolveTlsOptions({ lightningDir: lnDir, network: 'sequentia-testnet' }, 'node.example.com').ca,
    undefined,
    'Local lightningDir CA must never be loaded for remote hosts'
  );
  assert.strictEqual(
    resolveTlsOptions({ lightningDir: lnDir, network: 'sequentia-testnet' }, '198.51.100.10').ca,
    undefined,
    'Local lightningDir CA must never be loaded for non-loopback IPs'
  );

  // When both CA and certFingerprint are supplied, both must match before sending Rune.
  await assert.rejects(
    () => restCall({
      host: '127.0.0.1', port: legitPort, protocol: 'https', rune: 'BOTH_RUNE',
      caCertPath: certs.caPemPath, certFingerprint: '0'.repeat(64),
    }, 'getinfo'),
    /fingerprint mismatch/i
  );

  // Malformed fingerprint, invalid method traversal, and header CRLF injection are rejected.
  assert.throws(() => normalizeFingerprint('not-a-hex-digest'), /invalid TLS certificate/);
  await assert.rejects(() => restCall({ host: '127.0.0.1', port: legitPort, certFingerprint: '1234' }, 'getinfo'), /fingerprint/);
  await assert.rejects(() => restCall({ host: '127.0.0.1', port: legitPort }, '../plugin'), /invalid RPC method/);
  await assert.rejects(() => restCall({ host: '127.0.0.1', port: legitPort, rune: 'a\r\nX-Evil: 1' }, 'getinfo'), /invalid rune/);
});

test('writeSecretFile enforces 0600 permissions even when overwriting a world-readable file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulmen-perm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cfgFile = path.join(dir, 'sub', 'config.json');
  writeSecretFile(cfgFile, '{"rune":"secret-1"}');
  assert.strictEqual(fs.readFileSync(cfgFile, 'utf8'), '{"rune":"secret-1"}');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(cfgFile).mode & 0o777, 0o600);
    // Loosen permissions to 0644, then save again: must be tightened back to 0600.
    fs.chmodSync(cfgFile, 0o644);
    assert.strictEqual(fs.statSync(cfgFile).mode & 0o777, 0o644);
  }
  writeSecretFile(cfgFile, '{"rune":"secret-2"}');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(cfgFile).mode & 0o777, 0o600);
  }
  assert.strictEqual(fs.readFileSync(cfgFile, 'utf8'), '{"rune":"secret-2"}');
  assert.deepStrictEqual(fs.readdirSync(path.dirname(cfgFile)), ['config.json']);
});

// --- 2. Config newline injection, WSL argv safety & IPC / BrowserWindow lockdown ---

test('renderConfig strictly rejects newlines, NULs, control chars, and invalid hosts/ports', () => {
  assert.throws(
    () => renderConfig({ network: 'sequentia-testnet', backend: { pass: 'secret\nplugin=/tmp/evil' } }),
    /control characters/
  );
  assert.throws(
    () => renderConfig({ network: 'sequentia-testnet', backend: { user: 'admin\rbitcoin-cli=/bin/sh' } }),
    /control characters/
  );
  assert.throws(
    () => renderConfig({ network: 'sequentia-testnet', backend: { host: '127.0.0.1\nclnrest-host=0.0.0.0' } }),
    /control characters/
  );
  assert.throws(
    () => renderConfig({ network: 'sequentia-testnet', backend: { host: '127.0.0.1; whoami' } }),
    /Invalid backend\.host/
  );
  assert.throws(
    () => renderConfig({ network: 'sequentia-testnet', backend: { port: '18332\nplugin=/x' } }),
    /Invalid backend\.port/
  );
  assert.throws(
    () => renderConfig({ network: 'sequentia-testnet', backend: { port: 70000 } }),
    /Invalid backend\.port/
  );
  assert.throws(
    () => renderConfig({ network: 'sequentia-testnet', cliPath: '/opt/bin/cli\0evil' }),
    /control characters/
  );
  assert.throws(
    () => renderConfig({ network: 'sequentia-testnet\nevil=1', backend: {} }),
    /Invalid network/
  );
  assert.throws(
    () => renderConfig({ network: 'testnet4', extra: ['force-feerates=1000\nplugin=/evil'] }),
    /control characters/
  );
});

test('NodeManager._startWSL uses pure argv arrays (never sh -c) and configures HTTPS clnrest with local CA', async () => {
  assert.strictEqual(
    parseProcNetRouteGateway('Iface\tDestination\tGateway\tFlags\neth0\t00000000\t012011AC\t0003\n'),
    '172.17.32.1'
  );

  const execCalls = [];
  const spawnCalls = [];
  let writtenStdin = '';

  const fakeExecFile = (cmd, args, _opts, cb) => {
    execCalls.push({ cmd, args });
    if (args[0] === '--status') return cb(null, 'Default Version: 2\n', '');
    if (args[0] === '-l') return cb(null, 'fulmen-seqln\n', '');
    if (args.includes('/usr/bin/perl')) {
      const targetHost = args[args.length - 2];
      // Simulate NAT WSL2: 127.0.0.1 fails, default gateway 172.17.32.1 succeeds.
      return targetHost === '172.17.32.1' ? cb(null, '', '') : cb(new Error('unreachable'), '', '');
    }
    if (args.includes('/proc/net/route')) {
      return cb(null, 'Iface\tDestination\tGateway\tFlags\neth0\t00000000\t012011AC\t0003\n', '');
    }
    if (args.includes('/usr/bin/mkdir')) return cb(null, '', '');
    if (args.includes('getinfo')) return cb(null, '{"id":"02abc"}', '');
    if (args.some((a) => String(a).endsWith('/ca.pem'))) {
      return cb(null, '-----BEGIN CERTIFICATE-----\nFAKECA\n-----END CERTIFICATE-----\n', '');
    }
    if (args.includes('createrune')) return cb(null, '{"rune":"minted-rune-1"}', '');
    return cb(null, '', '');
  };

  const fakeSpawn = (cmd, args) => {
    spawnCalls.push({ cmd, args });
    const proc = new EventEmitter();
    proc.pid = 4242;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    if (args.includes('/usr/bin/install')) {
      proc.stdin = {
        end(data) {
          writtenStdin = String(data);
          process.nextTick(() => proc.emit('exit', 0, null));
        },
      };
    }
    return proc;
  };

  const nm = new NodeManager({ platform: 'win32', execFile: fakeExecFile, spawn: fakeSpawn });
  await nm.start('sequentia-testnet', {
    backend: { host: '127.0.0.1', port: 18332, user: 'rpcu', pass: "pa'ss$word`id`" },
  });

  // Verify ZERO sh or bash invocations anywhere in execFile or spawn!
  for (const c of [...execCalls, ...spawnCalls]) {
    assert.strictEqual(c.cmd, 'wsl');
    assert.ok(!c.args.includes('sh'), `Unexpected shell invocation in args: ${JSON.stringify(c.args)}`);
    assert.ok(!c.args.includes('bash'), `Unexpected bash invocation in args: ${JSON.stringify(c.args)}`);
    assert.ok(!c.args.includes('-c'), `Unexpected -c shell flag in args: ${JSON.stringify(c.args)}`);
  }

  // Verify password with single quotes / backticks / $ was written safely via stdin, with NAT gateway rewrite.
  assert.match(writtenStdin, /^bitcoin-rpcconnect=172\.17\.32\.1$/m);
  assert.ok(writtenStdin.includes("bitcoin-rpcpassword=pa'ss$word`id`\n"));

  // Verify lightningd was spawned via /usr/bin/env with --clnrest-protocol=https and transport pins caCert.
  const lnSpawn = spawnCalls.find((c) => c.args.includes('/usr/bin/env'));
  assert.ok(lnSpawn);
  assert.ok(lnSpawn.args.includes('--clnrest-protocol=https'));
  const st = nm.status().networks['sequentia-testnet'];
  assert.strictEqual(st.transport.protocol, 'https');
  assert.match(st.transport.caCert, /BEGIN CERTIFICATE/);
  assert.strictEqual(st.transport.rune, 'minted-rune-1');

  // Unsafe WSL paths or distro names are rejected before spawning anything.
  const nm2 = new NodeManager({ platform: 'win32', execFile: fakeExecFile, spawn: fakeSpawn });
  await assert.rejects(() => nm2.start('sequentia-testnet', { wslDistro: 'bad;distro' }), /Invalid WSL distro/);
  await assert.rejects(() => nm2.start('sequentia-testnet', { wslLightningDir: '/root/../etc' }), /Invalid wslLightningDir/);
  await assert.rejects(() => nm2.start('sequentia-testnet', { extraArgs: ['--ok', '--bad\narg'] }), /control characters/);
});

test('IPC security guards: RPC allowlist, set-node-settings allowlist, reveal-path confinement, and BrowserWindow lockdown', () => {
  // Allowed wallet RPCs pass; dangerous administrative/code-exec RPCs are blocked.
  for (const m of ['getinfo', 'listfunds', 'listpeerchannels', 'decode', 'pay', 'listpays', 'invoice', 'connect', 'fundchannel', 'close', 'newaddr', 'withdraw']) {
    assert.ok(ALLOWED_RPC_METHODS.has(m));
    assert.strictEqual(assertAllowedRpcMethod(m), m);
  }
  for (const blocked of ['plugin', 'stop', 'setconfig', 'createrune', 'showrunes', 'destroyrune', 'dev-rhash', 'sql', 'exposesecret', 'reckless', '', null]) {
    assert.throws(() => assertAllowedRpcMethod(blocked), /not permitted/);
  }

  // set-node-settings allowlists only { enabled, backend: { host, port, user, pass } }.
  const cur = defaultNodeEntry('sequentia-testnet');
  const updated = applyNodeSettingsPatch('sequentia-testnet', cur, {
    enabled: true,
    backend: { host: '10.0.0.5', port: 18884, user: 'alice', pass: 's3cr3t' },
  });
  assert.strictEqual(updated.backend.host, '10.0.0.5');
  assert.strictEqual(updated.backend.port, 18884);
  assert.strictEqual(updated.lightningdPath, undefined);
  assert.deepStrictEqual(updated.extraArgs, []);

  assert.throws(() => applyNodeSettingsPatch('__proto__', cur, { enabled: true }), /unknown network/);
  assert.throws(() => applyNodeSettingsPatch('sequentia-testnet', cur, { lightningdPath: '/bin/sh' }), /Disallowed node setting: lightningdPath/);
  assert.throws(() => applyNodeSettingsPatch('sequentia-testnet', cur, { extraArgs: ['--plugin=/tmp/p'] }), /Disallowed node setting: extraArgs/);
  assert.throws(() => applyNodeSettingsPatch('sequentia-testnet', cur, { lightningDir: '/tmp/hijack' }), /Disallowed node setting: lightningDir/);
  assert.throws(() => applyNodeSettingsPatch('sequentia-testnet', cur, { backend: { host: '127.0.0.1', extra: 1 } }), /Disallowed backend setting/);
  assert.throws(() => applyNodeSettingsPatch('sequentia-testnet', cur, { backend: { pass: 'bad\npass' } }), /control characters/);

  // Transport and socket sanitizers strip unknown fields and reject control chars.
  const fp = 'a'.repeat(64);
  const cleanT = sanitizeTransport({
    host: 'node.example.com', port: '3010', protocol: 'https', rune: 'r1',
    certFingerprint: 'SHA256:' + fp.toUpperCase(), evilField: 'dropped',
  });
  assert.deepStrictEqual(cleanT, {
    type: 'rest', host: 'node.example.com', port: 3010, protocol: 'https', rune: 'r1', certFingerprint: fp,
  });
  assert.throws(() => sanitizeTransport({ host: '127.0.0.1', port: 9737, rune: 'a\nb' }), /control characters/);
  assert.throws(() => sanitizeSocketPath('/tmp/sock\nfoo'), /control characters/);

  // reveal-path confines shell.showItemInFolder strictly to managed wallet files.
  const cfg = { nodes: { 'sequentia-testnet': cur, testnet4: defaultNodeEntry('testnet4') } };
  const hsm = path.join(cur.lightningDir, 'sequentia-testnet', 'hsm_secret');
  assert.strictEqual(validateRevealPath(hsm, cfg), path.resolve(hsm));
  assert.throws(() => validateRevealPath('/etc/passwd', cfg), /outside managed wallet/);
  assert.throws(() => validateRevealPath(path.join(cur.lightningDir, '..', 'other'), cfg), /outside managed wallet/);

  // BrowserWindow webContents navigation & popup lockdown.
  let openHandler = null;
  const listeners = {};
  hardenWebContents({
    setWindowOpenHandler: (fn) => { openHandler = fn; },
    on: (ev, fn) => { listeners[ev] = fn; },
  });
  assert.deepStrictEqual(openHandler({ url: 'https://evil.example' }), { action: 'deny' });
  let navPrevented = false;
  listeners['will-navigate']({ preventDefault: () => { navPrevented = true; } }, 'https://evil.example');
  assert.strictEqual(navPrevented, true);
  let webviewPrevented = false;
  listeners['will-attach-webview']({ preventDefault: () => { webviewPrevented = true; } });
  assert.strictEqual(webviewPrevented, true);
});

// --- 3. O(N) UTF-8 JSON stream parser & bounded RPC/HTTP response buffers ---

test('cln.js stream parser handles split multi-byte UTF-8 chunks, runs in O(N), and enforces maxBytes', async (t) => {
  // Split 2-byte (¢), 3-byte (⚡, ↔), and 4-byte (𝄞) UTF-8 characters byte-by-byte across chunks.
  const payloadObj = { jsonrpc: '2.0', id: 'fulmen-1', result: { alias: '⚡Fulmen↔SeqLN¢𝄞', note: 'quote " and brace { in string }' } };
  const rawBytes = Buffer.from(JSON.stringify(payloadObj) + '\n\n', 'utf8');
  const parser = createJSONObjectParser(4096);
  const out = [];
  for (let i = 0; i < rawBytes.length; i++) {
    out.push(...parser.push(rawBytes.subarray(i, i + 1)));
  }
  assert.strictEqual(out.length, 1);
  assert.deepStrictEqual(JSON.parse(out[0]), payloadObj);
  assert.strictEqual(extractJSONObjects('}\n{"a":1}').objects[0], '{"a":1}');

  // Unframed non-JSON stream flood at depth 0 is also bounded by maxBytes.
  const idleParser = createJSONObjectParser(128);
  assert.throws(() => idleParser.push(' '.repeat(256)), /exceeded 128 bytes/);

  // O(N) throughput check: 4 MiB JSON object delivered in 4,096 x 1 KiB chunks completes quickly.
  const bigStr = 'x'.repeat(4 * 1024 * 1024);
  const bigBuf = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: '1', result: bigStr }), 'utf8');
  const fastParser = createJSONObjectParser(8 * 1024 * 1024);
  const t0 = Date.now();
  let bigObjs = [];
  for (let off = 0; off < bigBuf.length; off += 1024) {
    const got = fastParser.push(bigBuf.subarray(off, off + 1024));
    if (got.length) bigObjs = got;
  }
  const elapsedMs = Date.now() - t0;
  assert.strictEqual(bigObjs.length, 1);
  assert.strictEqual(JSON.parse(bigObjs[0]).result.length, bigStr.length);
  assert.ok(elapsedMs < 1500, `Expected linear-time parsing (<1500ms), took ${elapsedMs}ms`);

  // End-to-end local IPC socket/pipe test: split UTF-8 and >53-bit numeric integers succeed,
  // oversized reply is rejected immediately. Uses a Windows named pipe on win32 so the full
  // test runs natively on windows-latest as well as POSIX platforms.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulmen-sock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sockPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\fulmen-test-${process.pid}-${Date.now()}`
    : path.join(dir, 'lightning-rpc');

  let mode = 'utf8';
  const unixSrv = net.createServer((conn) => {
    let reqBuf = '';
    conn.on('data', (d) => {
      reqBuf += d.toString('utf8');
      if (!reqBuf.includes('\n\n')) return;
      const req = JSON.parse(reqBuf.trim());
      if (mode === 'utf8') {
        const replyStr = `{"jsonrpc":"2.0","id":${JSON.stringify(req.id)},"result":{"alias":"⚡node↔ok","amount_msat":9007199254740993000,"spendable_msat":18446744073709551615}}\n\n`;
        const reply = Buffer.from(replyStr, 'utf8');
        // Split right inside the 3-byte UTF-8 sequence for ⚡.
        const idx = reply.indexOf(Buffer.from('⚡'));
        conn.write(reply.subarray(0, idx + 1));
        setTimeout(() => conn.write(reply.subarray(idx + 1)), 10);
      } else {
        conn.write('{"jsonrpc":"2.0","id":"' + req.id + '","result":"' + 'A'.repeat(4096) + '"}');
      }
    });
  });
  await new Promise((r) => unixSrv.listen(sockPath, r));
  t.after(() => closeServer(unixSrv));

  const res = await call(sockPath, 'getinfo', {});
  assert.strictEqual(res.alias, '⚡node↔ok');
  assert.strictEqual(res.amount_msat, '9007199254740993000');
  assert.strictEqual(parseMsat(res.amount_msat), 9007199254740993000n);
  assert.strictEqual(fmtAtoms(res.amount_msat), '9,007,199,254,740,993');
  assert.strictEqual(parseMsat(res.spendable_msat), 18446744073709551615n);

  mode = 'oversize';
  await assert.rejects(
    () => call(sockPath, 'getinfo', {}, 5000, { maxBytes: 1024 }),
    /exceeded 1024 bytes/
  );
  await assert.rejects(
    () => call(sockPath, 'bad/method', {}),
    /invalid RPC method/
  );
});

test('cln-rest.js and cln.js preserve >53-bit numeric JSON integers without float rounding', async (t) => {
  // Direct unit check for both V8 reviver-backed parser and lexical fallback helper.
  const rawJson = '{"outputs":[{"amount_msat":9007199254740993000,"max_u64":18446744073709551615,"safe":42,"flt":9007199254740993000.5,"txt":"num 9007199254740993000 in string"}]}';
  for (const decoded of [parseJsonPreservingLargeInts(rawJson), JSON.parse(quoteUnsafeJsonIntegers(rawJson))]) {
    const out = decoded.outputs[0];
    assert.strictEqual(out.amount_msat, '9007199254740993000');
    assert.strictEqual(parseMsat(out.amount_msat), 9007199254740993000n);
    assert.strictEqual(fmtAtoms(out.amount_msat), '9,007,199,254,740,993');
    assert.strictEqual(out.max_u64, '18446744073709551615');
    assert.strictEqual(parseMsat(out.max_u64), 18446744073709551615n);
    assert.strictEqual(out.safe, 42);
    assert.strictEqual(typeof out.flt, 'number');
    assert.strictEqual(out.txt, 'num 9007199254740993000 in string');
  }

  // End-to-end cln-rest.js decoding check with raw numeric >53-bit amount_msat fields.
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"outputs":[{"amount_msat":9007199254740993000}],"spendable_msat":18446744073709551615}');
  });
  const port = await listenServer(srv);
  t.after(() => closeServer(srv));

  const reply = await restCall({ host: '127.0.0.1', port, protocol: 'http' }, 'listfunds');
  assert.strictEqual(reply.outputs[0].amount_msat, '9007199254740993000');
  assert.strictEqual(parseMsat(reply.outputs[0].amount_msat), 9007199254740993000n);
  assert.strictEqual(fmtAtoms(reply.outputs[0].amount_msat), '9,007,199,254,740,993');
  assert.strictEqual(parseMsat(reply.spendable_msat), 18446744073709551615n);
});

test('cln-rest.js and backendRpc enforce strict maximum response byte limits', async (t) => {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"result":"');
    res.write('B'.repeat(4096));
    res.end('"}');
  });
  const port = await listenServer(srv);
  t.after(() => closeServer(srv));

  await assert.rejects(
    () => restCall({ host: '127.0.0.1', port, protocol: 'http', maxBytes: 1024 }, 'getinfo'),
    /exceeded 1024 bytes/
  );
  await assert.rejects(
    () => backendRpc({ host: '127.0.0.1', port }, 'getblockchaininfo', [], { maxBytes: 1024 }),
    /exceeded 1024 bytes/
  );
});

// --- 4. Supply-chain workflow & rootfs builder verification ---

test('win-installer.yml eliminates script interpolation and enforces HTTPS + SHA-256 verification', () => {
  const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'win-installer.yml'), 'utf8');
  // Extract all `run:` blocks and verify no `${{ ... }}` expression is ever expanded inside shell commands.
  const lines = yml.split('\n');
  let inRun = false;
  let runIndent = 0;
  for (const line of lines) {
    const m = line.match(/^(\s*)run:\s*(.*)$/);
    if (m) {
      assert.ok(!m[2].includes('${{'), `Direct expression expansion in run line: ${line}`);
      inRun = m[2] === '|' || m[2] === '>';
      runIndent = m[1].length;
      continue;
    }
    if (inRun) {
      if (line.trim() === '') continue;
      const indent = line.match(/^(\s*)/)[1].length;
      if (indent <= runIndent) inRun = false;
      else assert.ok(!line.includes('${{'), `Direct expression expansion inside run block: ${line}`);
    }
  }
  assert.match(yml, /ROOTFS_URL:\s*\$\{\{/);
  assert.match(yml, /ROOTFS_SHA256:\s*\$\{\{/);
  assert.match(yml, /sha256sum -c -/);
});

test('make-wsl-rootfs.sh rejects non-HTTPS URLs, invalid digests, and corrupted tarballs before extraction', (t) => {
  const bashBin = findGitBash();
  if (!bashBin) return t.skip('Git Bash not available on this Windows host');
  const toPosix = (p) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);

  const script = path.join(__dirname, '..', 'build', 'make-wsl-rootfs.sh');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulmen-rootfs-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Create dummy executable placeholders for lightningd and clnrest so the script reaches checksum verification.
  const bundleBin = path.join(dir, 'bundle', 'bin');
  fs.mkdirSync(bundleBin, { recursive: true });
  const fakeLn = path.join(bundleBin, 'lightningd');
  const fakeRest = path.join(dir, 'clnrest');
  fs.writeFileSync(fakeLn, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(fakeRest, '#!/bin/sh\n', { mode: 0o755 });

  // Copy script into temp dir so $HERE/cache is isolated inside temp dir.
  const tempScript = path.join(dir, 'make-wsl-rootfs.sh');
  fs.copyFileSync(script, tempScript);
  fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'cache', 'ubuntu-base-test.tar.gz'), 'corrupted-tarball-bytes');

  const baseEnv = Object.assign({}, process.env, {
    BUNDLE: toPosix(path.join(dir, 'bundle')),
    CLNREST: toPosix(fakeRest),
  });

  // 1. Non-HTTPS BASE_URL is rejected.
  const rHttp = spawnSync(bashBin, [toPosix(tempScript)], {
    env: Object.assign({}, baseEnv, { BASE_URL: 'http://example.com/ubuntu-base-test.tar.gz' }),
    encoding: 'utf8',
  });
  assert.notStrictEqual(rHttp.status, 0);
  assert.match(rHttp.stderr, /https:\/\//);

  // 2. Empty or malformed BASE_SHA256 is rejected.
  const rBadHash = spawnSync(bashBin, [toPosix(tempScript)], {
    env: Object.assign({}, baseEnv, { BASE_URL: 'https://example.com/ubuntu-base-test.tar.gz', BASE_SHA256: 'short' }),
    encoding: 'utf8',
  });
  assert.notStrictEqual(rBadHash.status, 0);
  assert.match(rBadHash.stderr, /64-character hex/);

  // 3. Cached tarball failing SHA-256 verification aborts before tar extraction.
  const rMismatch = spawnSync(bashBin, [toPosix(tempScript)], {
    env: Object.assign({}, baseEnv, {
      BASE_URL: 'https://example.com/ubuntu-base-test.tar.gz',
      BASE_SHA256: '0'.repeat(64),
    }),
    encoding: 'utf8',
  });
  assert.notStrictEqual(rMismatch.status, 0);
  assert.strictEqual(fs.existsSync(path.join(dir, 'wsl', 'rootfs-stage')), false);
});
