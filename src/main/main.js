'use strict';
let electron = null;
try { electron = require('electron'); } catch {}
const { app, BrowserWindow, ipcMain, shell } = typeof electron === 'object' && electron !== null ? electron : {};
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { call } = require('./cln');
const { restCall, normalizeFingerprint } = require('./cln-rest');
const {
  NodeManager,
  chainCliName,
  writeSecretFile,
  assertNoControlChars,
  assertValidHost,
  assertValidPort,
} = require('./node');

const nodeMgr = new NodeManager();

// Networks Fulmen can manage. sequentia-testnet is the home network; testnet4
// is the optional Bitcoin-side node (SeqLN runs on Bitcoin networks too, and
// the dual-chain pair is what pure-LN asset<->BTC swaps run on).
const NETWORKS = {
  'sequentia-testnet': { label: 'Sequentia testnet', backendName: 'Sequentia node (sequentiad)', defaultPort: 18332, clnrestPort: 9737 },
  'testnet4':          { label: 'Bitcoin testnet4',  backendName: 'Bitcoin node (bitcoind)',    defaultPort: 48332, clnrestPort: 9738 },
};

const MAX_BACKEND_RPC_BYTES = 4 * 1024 * 1024;

// Only the wallet RPC methods the UI invokes are reachable through the `rpc`
// IPC channel. Administrative or code-execution methods (`plugin`, `stop`,
// `setconfig`, `createrune`, `dev-*`, `sql`, `exposesecret`, etc.) are blocked.
const ALLOWED_RPC_METHODS = new Set([
  'getinfo',
  'listfunds',
  'listpeerchannels',
  'decode',
  'pay',
  'listpays',
  'invoice',
  'connect',
  'fundchannel',
  'close',
  'newaddr',
  'withdraw',
]);

const ALLOWED_NODE_PATCH_KEYS = new Set(['enabled', 'backend']);
const ALLOWED_BACKEND_KEYS = new Set(['host', 'port', 'user', 'pass']);

function hasNetwork(network) {
  return typeof network === 'string' && Object.prototype.hasOwnProperty.call(NETWORKS, network);
}

function assertAllowedRpcMethod(method) {
  if (typeof method !== 'string' || !ALLOWED_RPC_METHODS.has(method)) {
    throw new Error(`RPC method not permitted: ${String(method)}`);
  }
  return method;
}

function sanitizeBackend(input, fallback = {}, defaultPort = 18332) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid backend configuration');
  }
  for (const k of Object.keys(input)) {
    if (!ALLOWED_BACKEND_KEYS.has(k)) {
      throw new Error(`Disallowed backend setting: ${k}`);
    }
  }
  const rawHost = input.host !== undefined ? input.host : (fallback.host || '127.0.0.1');
  const host = rawHost === '' ? '127.0.0.1' : assertValidHost(rawHost, 'backend.host');

  const rawPort = input.port !== undefined ? input.port : fallback.port;
  const port = (rawPort === undefined || rawPort === null || rawPort === '')
    ? defaultPort
    : assertValidPort(rawPort, 'backend.port');

  const rawUser = input.user !== undefined ? input.user : (fallback.user || '');
  const user = rawUser === '' ? '' : assertNoControlChars(rawUser, 'backend.user').trim();

  const rawPass = input.pass !== undefined ? input.pass : (fallback.pass || '');
  const pass = rawPass === '' ? '' : assertNoControlChars(rawPass, 'backend.pass');

  return { host, port, user, pass };
}

function applyNodeSettingsPatch(network, cur, patch) {
  if (!hasNetwork(network)) throw new Error(`unknown network ${String(network)}`);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Invalid node settings patch');
  }
  for (const k of Object.keys(patch)) {
    if (!ALLOWED_NODE_PATCH_KEYS.has(k)) {
      throw new Error(`Disallowed node setting: ${k}`);
    }
  }
  const base = cur || defaultNodeEntry(network);
  const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : Boolean(base.enabled);
  const backend = patch.backend !== undefined
    ? sanitizeBackend(patch.backend, base.backend, NETWORKS[network].defaultPort)
    : sanitizeBackend(base.backend || {}, {}, NETWORKS[network].defaultPort);

  return {
    enabled,
    lightningDir: defaultNodeEntry(network).lightningDir,
    backend,
    clnrestPort: NETWORKS[network].clnrestPort,
    rune: base.rune || '',
    extraArgs: [],
  };
}

function sanitizeSocketPath(sock) {
  const s = String(sock || '').trim();
  if (s) assertNoControlChars(s, 'socket path');
  return s;
}

function sanitizeTransport(t) {
  if (!t || typeof t !== 'object' || !t.port) return null;
  const host = t.host ? assertValidHost(t.host, 'clnrest host') : '127.0.0.1';
  const port = assertValidPort(t.port, 'clnrest port');
  const protocol = t.protocol === 'http' ? 'http' : 'https';
  const rune = t.rune ? assertNoControlChars(String(t.rune).trim(), 'rune') : '';
  const out = { type: 'rest', host, port, protocol, rune };
  if (t.caCertPath) {
    out.caCertPath = assertNoControlChars(String(t.caCertPath).trim(), 'CA certificate path');
  }
  if (t.certFingerprint) {
    out.certFingerprint = normalizeFingerprint(t.certFingerprint);
  }
  return out;
}

function validateRevealPath(targetPath, cfg) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('Missing path to reveal');
  }
  assertNoControlChars(targetPath, 'reveal path');
  const resolved = path.resolve(targetPath);
  const allowed = new Set();
  const nodes = (cfg && cfg.nodes) || {};
  for (const n of Object.keys(NETWORKS)) {
    const entry = nodes[n] || defaultNodeEntry(n);
    const baseDir = entry.lightningDir || defaultNodeEntry(n).lightningDir;
    const netDir = path.resolve(baseDir, n);
    allowed.add(netDir);
    allowed.add(path.resolve(netDir, 'hsm_secret'));
    allowed.add(path.resolve(netDir, 'emergency.recover'));
  }
  if (!allowed.has(resolved)) {
    throw new Error('Refusing to reveal path outside managed wallet directory');
  }
  return resolved;
}

function hardenWebContents(webContents) {
  if (!webContents) return;
  if (typeof webContents.setWindowOpenHandler === 'function') {
    webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  }
  if (typeof webContents.on === 'function') {
    webContents.on('will-navigate', (event) => { event.preventDefault(); });
    webContents.on('will-attach-webview', (event) => { event.preventDefault(); });
  }
}

// --- persistent config -------------------------------------------------------
function configPath() { return path.join(app.getPath('userData'), 'config.json'); }
function defaultSocket() {
  const cands = [
    path.join(os.homedir(), '.lightning', 'bitcoin', 'lightning-rpc'),
    path.join(os.homedir(), '.lightning', 'lightning-rpc'),
    path.join(os.homedir(), '.lightning', 'sequentia-testnet', 'lightning-rpc'),
    path.join(os.homedir(), '.lightning', 'regtest', 'lightning-rpc'),
  ];
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch {} }
  return '';
}
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(configPath(), 'utf8')); } catch { return {}; }
}
function saveConfig(cfg) {
  try { writeSecretFile(configPath(), JSON.stringify(cfg, null, 2)); } catch {}
}
function defaultNodeEntry(network) {
  return {
    enabled: network === 'sequentia-testnet',
    lightningDir: path.join(os.homedir(), '.fulmen', 'seqln', network),
    backend: { host: '127.0.0.1', port: NETWORKS[network].defaultPort, user: '', pass: '' },
    clnrestPort: NETWORKS[network].clnrestPort,
    rune: '',
    extraArgs: [],
  };
}
let config = null;
function getConfig() {
  if (!config) {
    config = loadConfig();
    if (!config.version) {
      // migrate v1 {node:{lightningdPath,lightningDir,network}} -> v2 nodes map
      const old = config.node;
      config = {
        version: 2,
        onboarded: !!(config.socket || config.transport || (old && old.lightningdPath)),
        mode: config.mode || 'managed',
        activeNetwork: 'sequentia-testnet',
        socket: config.socket || defaultSocket(),
        transport: config.transport || null,
        nodes: {},
      };
      if (old && old.network && hasNetwork(old.network)) {
        config.nodes[old.network] = Object.assign(defaultNodeEntry(old.network), { enabled: true });
      }
    }
    for (const n of Object.keys(NETWORKS)) if (!config.nodes[n]) config.nodes[n] = defaultNodeEntry(n);
    if (!hasNetwork(config.activeNetwork)) config.activeNetwork = 'sequentia-testnet';
    if (config.transport) {
      try { config.transport = sanitizeTransport(config.transport); } catch { config.transport = null; }
    }
  }
  return config;
}

// --- bundled SeqLN payload ----------------------------------------------------
// Release builds carry the runtime under <resources>/seqln (Linux/macOS) or the
// WSL rootfs tar under <resources>/wsl (Windows). `npm start` in a dev checkout
// falls back to the staged bundle in build/, so managed nodes work unpackaged.
function bundleDir() {
  const cands = [
    path.join(process.resourcesPath || '', 'seqln'),
    path.join(__dirname, '..', '..', 'build', 'seqln-linux-x64'),
  ];
  for (const c of cands) { try { if (fs.existsSync(path.join(c, 'bin', 'lightningd'))) return c; } catch {} }
  return null;
}
function rootfsPath() {
  const cands = [
    path.join(process.resourcesPath || '', 'wsl', 'Fulmen-seqln-rootfs.tar'),
    path.join(__dirname, '..', '..', 'build', 'wsl', 'Fulmen-seqln-rootfs.tar'),
  ];
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch {} }
  return null;
}

function nodeStartConfig(network) {
  if (!hasNetwork(network)) throw new Error(`unknown network ${String(network)}`);
  const c = getConfig();
  const entry = c.nodes[network] || defaultNodeEntry(network);
  const cfg = {
    lightningDir: defaultNodeEntry(network).lightningDir,
    backend: sanitizeBackend(entry.backend || {}, {}, NETWORKS[network].defaultPort),
    extraArgs: [],
    clnrestPort: NETWORKS[network].clnrestPort,
    rune: entry.rune || undefined,
    onRune: (net, rune) => { const cc = getConfig(); if (hasNetwork(net) && cc.nodes[net]) { cc.nodes[net].rune = rune; saveConfig(cc); } },
  };
  if (nodeMgr.isWindows()) {
    cfg.rootfsPath = rootfsPath();
  } else {
    const b = bundleDir();
    if (b) {
      cfg.lightningdPath = path.join(b, 'bin', 'lightningd');
      cfg.libDir = path.join(b, 'lib');
      cfg.cliPath = path.join(b, 'bin', chainCliName(network));
    }
  }
  return cfg;
}

// --- backend (chain RPC) probing ----------------------------------------------
// A plain JSON-RPC-over-HTTP call to sequentiad/bitcoind. Used by onboarding's
// "Test connection" and the sync-progress display; works identically on every
// platform (no CLI, no WSL import needed yet). bcli itself still uses the
// bundled CLI at runtime.
function backendRpc(backend, method, params, opts = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => { if (!settled) { settled = true; fn(val); } };

    let cleanBackend;
    try { cleanBackend = sanitizeBackend(backend || {}, {}, 18332); }
    catch (e) { return finish(reject, e); }

    const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_BACKEND_RPC_BYTES;
    const body = JSON.stringify({ jsonrpc: '1.0', id: 'fulmen', method, params: params || [] });
    const req = http.request({
      host: cleanBackend.host, port: cleanBackend.port,
      method: 'POST', path: '/', timeout: 8000,
      auth: cleanBackend.user ? `${cleanBackend.user}:${cleanBackend.pass}` : undefined,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      const chunks = [];
      let totalBytes = 0;
      res.on('data', (d) => {
        if (settled) return;
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          req.destroy();
          res.destroy();
          return finish(reject, new Error(`RPC response exceeded ${maxBytes} bytes`));
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        if (settled) return;
        if (res.statusCode === 401) return finish(reject, new Error('RPC authentication failed (check rpcuser/rpcpassword)'));
        try {
          const data = Buffer.concat(chunks, totalBytes).toString('utf8');
          const j = JSON.parse(data);
          if (j.error) return finish(reject, new Error(j.error.message || JSON.stringify(j.error)));
          finish(resolve, j.result);
        } catch { finish(reject, new Error(`unexpected RPC response (HTTP ${res.statusCode})`)); }
      });
      res.on('error', (e) => finish(reject, new Error(e.message)));
    });
    req.on('timeout', () => { req.destroy(new Error('connection timed out')); });
    req.on('error', (e) => finish(reject, new Error(e.message)));
    req.end(body);
  });
}

// --- transport selection -------------------------------------------------------
function currentTransport() {
  const c = getConfig();
  const s = nodeMgr.status();
  const active = s.networks[c.activeNetwork];
  if (active && active.running && active.transport) return active.transport;
  if (active && active.running && active.socketPath) return { type: 'socket', socket: active.socketPath };
  if (c.transport && c.transport.type === 'rest' && c.transport.port) return c.transport;
  if (c.socket) return { type: 'socket', socket: c.socket };
  return null;
}

async function callNode(method, params) {
  assertAllowedRpcMethod(method);
  const t = currentTransport();
  if (!t) throw new Error('No SeqLN node connected yet.');
  if (t.type === 'rest') return restCall(t, method, params || {});
  return call(t.socket, method, params || {});
}

// --- window --------------------------------------------------------------------
function createWindow() {
  const win = new BrowserWindow({
    width: 1080, height: 760, minWidth: 820, minHeight: 560,
    backgroundColor: '#0e1116',
    title: 'Fulmen',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setMenuBarVisibility(false);
  hardenWebContents(win.webContents);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

if (app && ipcMain && typeof app.requestSingleInstanceLock === 'function') {
  // --- IPC ---------------------------------------------------------------------
  ipcMain.handle('get-config', () => {
    const c = getConfig();
    return Object.assign({}, c, {
      networksMeta: NETWORKS,
      bundled: !!(nodeMgr.isWindows() ? rootfsPath() : bundleDir()),
      platform: process.platform,
      appVersion: app.getVersion(),
    });
  });
  ipcMain.handle('set-socket', (_e, sock) => {
    const c = getConfig();
    c.socket = sanitizeSocketPath(sock);
    c.transport = null;
    c.mode = 'external';
    saveConfig(c);
    return c;
  });
  ipcMain.handle('set-transport', (_e, t) => {
    const c = getConfig();
    c.transport = sanitizeTransport(t);
    if (c.transport) c.mode = 'external';
    saveConfig(c);
    return c;
  });
  ipcMain.handle('set-mode', (_e, mode) => { const c = getConfig(); c.mode = mode === 'managed' ? 'managed' : 'external'; saveConfig(c); return c; });
  ipcMain.handle('set-onboarded', (_e, v) => { const c = getConfig(); c.onboarded = !!v; saveConfig(c); return c; });
  ipcMain.handle('set-active-network', (_e, n) => { const c = getConfig(); if (hasNetwork(n)) c.activeNetwork = n; saveConfig(c); return c; });
  ipcMain.handle('set-node-settings', (_e, network, patch) => {
    const c = getConfig();
    c.nodes[network] = applyNodeSettingsPatch(network, c.nodes[network], patch);
    saveConfig(c);
    return c;
  });
  ipcMain.handle('test-backend', async (_e, network, backend) => {
    if (!hasNetwork(network)) throw new Error(`unknown network ${String(network)}`);
    const b = backend || getConfig().nodes[network].backend;
    const info = await backendRpc(b, 'getblockchaininfo');
    return { ok: true, chain: info.chain, blocks: info.blocks, headers: info.headers, ibd: info.initialblockdownload };
  });
  ipcMain.handle('backend-height', async (_e, network) => {
    if (!hasNetwork(network)) throw new Error(`unknown network ${String(network)}`);
    const b = getConfig().nodes[network].backend;
    return backendRpc(b, 'getblockcount');
  });
  ipcMain.handle('node-status', () => {
    const c = getConfig();
    return Object.assign({ mode: c.mode, activeNetwork: c.activeNetwork, onboarded: c.onboarded }, nodeMgr.status());
  });
  ipcMain.handle('node-start', async (_e, network) => {
    const n = network || getConfig().activeNetwork;
    if (!hasNetwork(n)) throw new Error(`unknown network ${String(n)}`);
    await nodeMgr.start(n, nodeStartConfig(n));
    return nodeMgr.status();
  });
  ipcMain.handle('node-stop', async (_e, network) => {
    if (network) {
      if (!hasNetwork(network)) throw new Error(`unknown network ${String(network)}`);
      await nodeMgr.stop(network);
    } else {
      await nodeMgr.stopAll();
    }
    return nodeMgr.status();
  });
  ipcMain.handle('node-logs', (_e, network) => {
    const n = network || getConfig().activeNetwork;
    if (!hasNetwork(n)) throw new Error(`unknown network ${String(n)}`);
    return nodeMgr.logs(n);
  });
  // hsm_secret / emergency backup surface: where the keys live for a managed node.
  ipcMain.handle('hsm-info', (_e, network) => {
    const n = network || getConfig().activeNetwork;
    if (!hasNetwork(n)) throw new Error(`unknown network ${String(n)}`);
    const entry = getConfig().nodes[n] || defaultNodeEntry(n);
    if (nodeMgr.isWindows()) {
      const dir = `\\\\wsl$\\fulmen-seqln\\root\\.fulmen\\seqln\\${n}\\${n}`;
      return { dir, hsmPath: dir + '\\hsm_secret', exists: null, wsl: true };
    }
    const dir = path.join(entry.lightningDir || defaultNodeEntry(n).lightningDir, n);
    const hsmPath = path.join(dir, 'hsm_secret');
    const emergency = path.join(dir, 'emergency.recover');
    return {
      dir, hsmPath, wsl: false,
      exists: fs.existsSync(hsmPath),
      emergency: fs.existsSync(emergency) ? emergency : null,
    };
  });
  ipcMain.handle('reveal-path', (_e, p) => {
    const safePath = validateRevealPath(p, getConfig());
    shell.showItemInFolder(safePath);
  });
  ipcMain.handle('rpc', (_e, method, params) => callNode(method, params));

  // Two Fulmens must not fight over the same managed node/data dir.
  if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    app.on('second-instance', () => {
      const w = BrowserWindow.getAllWindows()[0];
      if (w) { if (w.isMinimized()) w.restore(); w.focus(); }
    });

    app.whenReady().then(() => {
      createWindow();
      // Bring up managed nodes once the user has onboarded. Never block the
      // window; the renderer polls node-status and shows progress/errors.
      const c = getConfig();
      if (c.onboarded && c.mode === 'managed') {
        for (const [n, entry] of Object.entries(c.nodes)) {
          if (entry.enabled) nodeMgr.start(n, nodeStartConfig(n)).catch(() => {});
        }
      }
      app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
    });

    // Graceful shutdown: lightningd deserves a clean `stop` (db close) before we go.
    let quitting = false;
    app.on('before-quit', (e) => {
      if (quitting) return;
      quitting = true;
      e.preventDefault();
      Promise.race([nodeMgr.stopAll(), new Promise((r) => setTimeout(r, 8000))])
        .finally(() => app.exit(0));
    });
    app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  }
}

module.exports = {
  NETWORKS,
  ALLOWED_RPC_METHODS,
  MAX_BACKEND_RPC_BYTES,
  hasNetwork,
  assertAllowedRpcMethod,
  sanitizeBackend,
  applyNodeSettingsPatch,
  sanitizeSocketPath,
  sanitizeTransport,
  validateRevealPath,
  hardenWebContents,
  backendRpc,
  defaultNodeEntry,
};
