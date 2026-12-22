'use strict';
// NodeManager spawns and supervises LOCAL SeqLN (lightningd) nodes so Fulmen
// ships a bundled node instead of only connecting to an existing one. It can
// run one instance per network at a time (e.g. sequentia-testnet AND testnet4,
// the dual-chain setup pure-LN asset<->BTC swaps need).
//
//   - Linux/macOS: spawn lightningd directly; the GUI talks over the unix socket.
//   - Windows: SeqLN / Core Lightning is POSIX-only, so it runs inside WSL2 (a
//     Microsoft-shipped Linux VM). Fulmen imports a bundled SeqLN rootfs as a
//     dedicated WSL distro on first run, spawns lightningd + clnrest inside it,
//     and the GUI talks over clnrest (HTTPS on localhost TCP, authenticated by
//     the distro's ca.pem) since a cross-boundary unix socket is unreliable.
//
// SeqLN needs a chain backend. Its bcli plugin does not speak HTTP itself: it
// shells out to the node's CLI, which does the RPC. bcli invokes the Sequentia
// CLI under the legacy name elements-cli, so the bundle stages sequentia-cli
// under that name (see build/make-seqln-bundle.sh); bitcoin-cli serves the
// Bitcoin networks. Both ship in the bundle; the actual sequentiad/bitcoind
// can be local or remote. Backend settings are written to
// <lightning-dir>/config (mode 0600 - the RPC password never touches argv).
const { spawn: defaultSpawn, execFile: defaultExecFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const LOG_LINES = 500;
const NETWORK_RE = /^[a-z0-9-]+$/;
const DISTRO_RE = /^[a-zA-Z0-9._-]+$/;
const HOST_RE = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?|\[[0-9a-fA-F:]+\]|[0-9a-fA-F:]+)$/;

function assertNoControlChars(value, label) {
  const s = String(value);
  if (/[\x00-\x1f\x7f]/.test(s)) {
    throw new Error(`Invalid ${label}: control characters and newlines are not allowed`);
  }
  return s;
}

function assertValidNetwork(network) {
  if (typeof network !== 'string' || !NETWORK_RE.test(network)) {
    throw new Error(`Invalid network identifier: ${String(network)}`);
  }
  return network;
}

function assertValidHost(host, label = 'host') {
  const s = assertNoControlChars(host, label).trim();
  if (!s || !HOST_RE.test(s)) {
    throw new Error(`Invalid ${label}: ${s || '(empty)'}`);
  }
  return s;
}

function assertValidPort(port, label = 'port', min = 1) {
  const n = typeof port === 'number' ? port : Number(String(port).trim());
  if (!Number.isInteger(n) || n < min || n > 65535) {
    throw new Error(`Invalid ${label}: expected integer ${min}..65535`);
  }
  return n;
}

function assertValidPosixPath(p, label) {
  const s = assertNoControlChars(p, label);
  if (!s.startsWith('/') || /(?:^|\/)\.\.(?:\/|$)/.test(s)) {
    throw new Error(`Invalid ${label}: expected absolute normalized POSIX path`);
  }
  return s;
}

// Atomically write a secret-bearing config file with mode 0600, ensuring any
// pre-existing file with looser permissions is replaced by a 0600 inode.
function writeSecretFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

// Parse the default IPv4 gateway from Linux /proc/net/route without shelling out.
function parseProcNetRouteGateway(routeTable) {
  const lines = String(routeTable || '').split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].trim().split(/\s+/);
    if (cols.length < 3) continue;
    const [, dest, gw] = cols;
    if (dest === '00000000' && /^[0-9a-fA-F]{8}$/.test(gw) && gw !== '00000000') {
      const b0 = parseInt(gw.slice(6, 8), 16);
      const b1 = parseInt(gw.slice(4, 6), 16);
      const b2 = parseInt(gw.slice(2, 4), 16);
      const b3 = parseInt(gw.slice(0, 2), 16);
      return `${b0}.${b1}.${b2}.${b3}`;
    }
  }
  return '';
}

function waitForFile(p, timeoutMs) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      try { if (fs.existsSync(p)) return resolve(p); } catch {}
      if (Date.now() > deadline) return reject(new Error(`socket ${p} did not appear within ${timeoutMs}ms`));
      setTimeout(tick, 400);
    };
    tick();
  });
}

function execRunner(execFileImpl, cmd, args, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    execFileImpl(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${cmd} ${args.join(' ')}: ${err.message}${stderr ? ' — ' + stderr.toString().slice(0, 200) : ''}`));
      resolve(stdout.toString());
    });
  });
}

// Which chain CLI does bcli exec on this network? (bitcoin/chainparams.c .cli)
function chainCliName(network) {
  return /^(sequentia|liquid|elements)/.test(network) ? 'elements-cli' : 'bitcoin-cli';
}

// Render the lightningd config file for a managed instance. Only the backend
// options bcli understands (option names keep the bitcoin- prefix on every
// network, including Sequentia). Empty user/password lines are omitted so a
// local same-user node can fall back to cookie auth.
//
// The node is a wallet: it opens its connections itself and takes none, so it
// does not listen (autolisten=false). Listening on the network's default port
// would stop it from starting wherever another Lightning node already holds
// that port, as an operator's gateways do on the same machine (every WSL2
// distro shares one network), and would announce the machine's address.
//
// On a Bitcoin test network the node prices its own transactions at fixed
// rates (force-feerates, which lightningd takes on test networks only): a
// testnet4 node often has no fee estimate at all, for hours, and the node then
// refuses every channel open ("Cannot estimate fees (yet)"). The rates, in
// satoshis per 1,000 weight (250 to the sat/vB), in the order opening, mutual
// close, unilateral close, delayed to us, HTLC resolution, penalty: 30 sat/vB,
// what testnet4's mempool queues at, and 2 sat/vB for the commitment, which an
// anchor lifts when needed. A line of the same option in `extra` replaces it.
const TEST_NETWORK_FEERATES = 'force-feerates=7500/7500/500/7500/7500/7500';
const BITCOIN_TEST_NETWORKS = new Set(['testnet', 'testnet4', 'signet', 'regtest']);
function renderConfig({ network, backend, cliPath, extra }) {
  assertValidNetwork(network);
  if (extra !== undefined && !Array.isArray(extra)) {
    throw new Error('Invalid extra config: expected array of lines');
  }
  const own = (extra || []).map((l) => {
    if (typeof l !== 'string') throw new Error('Invalid extra config line: expected string');
    return assertNoControlChars(l, 'extra config line');
  });

  const lines = [`network=${network}`, 'autolisten=false'];
  if (BITCOIN_TEST_NETWORKS.has(network) && !own.some((l) => /^\s*force-feerates\s*=/.test(l))) {
    lines.push(TEST_NETWORK_FEERATES);
  }
  const b = backend || {};
  if (b.host !== undefined && b.host !== null && b.host !== '') {
    lines.push(`bitcoin-rpcconnect=${assertValidHost(b.host, 'backend.host')}`);
  }
  if (b.port !== undefined && b.port !== null && b.port !== '') {
    lines.push(`bitcoin-rpcport=${assertValidPort(b.port, 'backend.port')}`);
  }
  if (b.user !== undefined && b.user !== null && b.user !== '') {
    lines.push(`bitcoin-rpcuser=${assertNoControlChars(b.user, 'backend.user')}`);
  }
  if (b.pass !== undefined && b.pass !== null && b.pass !== '') {
    lines.push(`bitcoin-rpcpassword=${assertNoControlChars(b.pass, 'backend.pass')}`);
  }
  if (cliPath !== undefined && cliPath !== null && cliPath !== '') {
    lines.push(`bitcoin-cli=${assertNoControlChars(cliPath, 'cliPath')}`);
  }
  for (const l of own) lines.push(l);
  return lines.join('\n') + '\n';
}

class NodeInstance {
  constructor(network) {
    this.network = network;
    this.proc = null; this.socketPath = null; this.transport = null;
    this.lastError = null; this.startedAt = null; this.starting = false;
    this.logs = [];
  }
  log(chunk) {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (!line) continue;
      this.logs.push(line);
      if (this.logs.length > LOG_LINES) this.logs.splice(0, this.logs.length - LOG_LINES);
    }
  }
  status() {
    return {
      network: this.network, running: !!(this.proc && (this.socketPath || this.transport)),
      starting: this.starting, pid: this.proc ? this.proc.pid : null,
      socketPath: this.socketPath, transport: this.transport,
      lastError: this.lastError, startedAt: this.startedAt,
    };
  }
}

class NodeManager {
  constructor(opts = {}) {
    this.instances = new Map();
    this._execFile = opts.execFile || defaultExecFile;
    this._spawn = opts.spawn || defaultSpawn;
    this._platform = opts.platform || process.platform;
  }

  _run(cmd, args, timeoutMs = 30000) {
    return execRunner(this._execFile, cmd, args, timeoutMs);
  }

  supported() { return true; }
  isWindows() { return this._platform === 'win32'; }

  inst(network) {
    assertValidNetwork(network);
    if (!this.instances.has(network)) this.instances.set(network, new NodeInstance(network));
    return this.instances.get(network);
  }

  async start(network, cfg) {
    const inst = this.inst(network);
    if (inst.proc || inst.transport || inst.starting) return; // already running/starting
    inst.lastError = null; inst.starting = true;
    try {
      if (this.isWindows()) await this._startWSL(inst, cfg);
      else await this._startLocal(inst, cfg);
      inst.startedAt = Date.now();
    } finally { inst.starting = false; }
  }

  // --- Linux/macOS: spawn lightningd directly -------------------------------
  async _startLocal(inst, cfg) {
    const network = assertValidNetwork(inst.network);
    const lightningdPath = cfg.lightningdPath;
    const lightningDir = cfg.lightningDir || path.join(os.homedir(), '.fulmen', 'seqln', network);
    assertNoControlChars(lightningDir, 'lightningDir');
    if (!lightningdPath || !fs.existsSync(lightningdPath)) throw new Error(`lightningd not found at ${lightningdPath || '(unset)'}`);
    assertNoControlChars(lightningdPath, 'lightningdPath');
    const extraArgs = (cfg.extraArgs || []).map((a) => assertNoControlChars(a, 'extraArgs'));
    fs.mkdirSync(lightningDir, { recursive: true, mode: 0o700 });

    // Backend + network settings live in the config file (mode 0600), never on argv.
    const cliPath = cfg.cliPath; // absolute path to bundled elements-cli / bitcoin-cli
    writeSecretFile(
      path.join(lightningDir, 'config'),
      renderConfig({ network, backend: cfg.backend, cliPath, extra: cfg.extraConfig })
    );

    const args = [`--lightning-dir=${lightningDir}`, ...extraArgs];
    const env = Object.assign({}, process.env);
    if (cfg.libDir) env.LD_LIBRARY_PATH = cfg.libDir + (env.LD_LIBRARY_PATH ? ':' + env.LD_LIBRARY_PATH : '');
    const proc = this._spawn(lightningdPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    inst.proc = proc;
    proc.stdout.on('data', (d) => { inst.log(d); if (cfg.onLog) cfg.onLog(network, d.toString()); });
    proc.stderr.on('data', (d) => { inst.log(d); if (cfg.onLog) cfg.onLog(network, d.toString()); });
    proc.on('error', (e) => { inst.lastError = e.message; });
    proc.on('exit', (code, sig) => {
      if (inst.proc === proc) { inst.proc = null; inst.socketPath = null; }
      if (code && code !== 0) inst.lastError = `lightningd exited ${code}${sig ? '/' + sig : ''}`;
    });

    const sock = path.join(lightningDir, network, 'lightning-rpc');
    try { await waitForFile(sock, cfg.timeoutMs || 60000); }
    catch (e) { await this.stop(network); throw new Error(`${e.message}${inst.lastError ? ' (' + inst.lastError + ')' : ''}`); }
    inst.socketPath = sock;
    return sock;
  }

  // --- Windows: run SeqLN inside a bundled WSL2 distro ----------------------
  // Flow: 1. ensure WSL2, 2. first run imports the bundled rootfs as the
  // `fulmen-seqln` distro, 3. write the config file inside the distro (password
  // via stdin to /usr/bin/install -m 0600, zero shell interpolation), 4. spawn
  // lightningd + clnrest (HTTPS on 127.0.0.1), 5. load ca.pem + rune -> clnrest.
  async _startWSL(inst, cfg) {
    const network = assertValidNetwork(inst.network);
    const distro = String(cfg.wslDistro || 'fulmen-seqln');
    if (!DISTRO_RE.test(distro)) throw new Error(`Invalid WSL distro name: ${distro}`);
    const optBin = '/opt/seqln/bin';
    const lightningd = assertValidPosixPath(cfg.wslLightningd || `${optBin}/lightningd`, 'wslLightningd');
    const clnrest = assertValidPosixPath(cfg.wslClnrest || '/opt/seqln/plugins/clnrest', 'wslClnrest');
    const lightningCli = assertValidPosixPath(cfg.wslLightningCli || `${optBin}/lightning-cli`, 'wslLightningCli');
    const lightningDir = assertValidPosixPath(cfg.wslLightningDir || `/root/.fulmen/seqln/${network}`, 'wslLightningDir');
    const port = assertValidPort(cfg.clnrestPort || 9737, 'clnrestPort', 1024);
    const extraArgs = (cfg.extraArgs || []).map((a) => assertNoControlChars(a, 'extraArgs'));

    // 1. WSL present?
    try { await this._run('wsl', ['--status']); }
    catch { throw new Error('WSL2 is required to run SeqLN on Windows. Install it with `wsl --install` (Windows 10 2004+/11, virtualization enabled), reboot, then retry. Alternatively connect Fulmen to a remote SeqLN over clnrest in Settings.'); }

    // 2. import the distro on first run.
    let have = false;
    try { const list = await this._run('wsl', ['-l', '-q']); have = list.split(/\r?\n/).map((s) => s.trim().replace(/\0/g, '')).includes(distro); } catch {}
    if (!have) {
      if (!cfg.rootfsPath || !fs.existsSync(cfg.rootfsPath)) throw new Error(`SeqLN rootfs not found at ${cfg.rootfsPath || '(unset)'} — the bundled node image is missing.`);
      const installDir = cfg.wslInstallDir || path.join(os.homedir(), 'AppData', 'Local', 'Fulmen', 'wsl');
      fs.mkdirSync(installDir, { recursive: true });
      await this._run('wsl', ['--import', distro, installDir, cfg.rootfsPath, '--version', '2'], 300000);
    }

    // 3. config file inside the distro; password goes over stdin, never argv or sh -c.
    // A backend on the Windows HOST is not 127.0.0.1 from inside WSL2 (NAT):
    // if localhost is unreachable from the distro, fall back to the default
    // gateway read from /proc/net/route. Win11 mirrored networking keeps
    // localhost working, so we probe before rewriting.
    const backend = Object.assign({}, cfg.backend);
    if (backend.host && backend.port !== undefined && backend.port !== null && backend.port !== '' && /^(127\.0\.0\.1|localhost)$/.test(String(backend.host))) {
      const probeHost = assertValidHost(backend.host, 'backend.host');
      const probePort = assertValidPort(backend.port, 'backend.port');
      const probe = (h) => this._run('wsl', [
        '-d', distro, '--',
        '/usr/bin/perl', '-MIO::Socket::INET', '-e',
        'exit(IO::Socket::INET->new(PeerHost=>$ARGV[0],PeerPort=>$ARGV[1],Timeout=>3)?0:1)',
        h, String(probePort),
      ], 8000).then(() => true).catch(() => false);
      if (!(await probe(probeHost))) {
        try {
          const routeOut = await this._run('wsl', ['-d', distro, '--', '/usr/bin/cat', '/proc/net/route'], 8000);
          const gw = parseProcNetRouteGateway(routeOut);
          if (gw && await probe(gw)) {
            backend.host = gw;
            inst.log(`backend on the Windows host: reaching it at ${gw} from WSL (add rpcallowip for the WSL subnet to your node config if auth fails)`);
          }
        } catch {}
      }
    }
    const cliPath = `${optBin}/${chainCliName(network)}`;
    const confText = renderConfig({ network, backend, cliPath, extra: cfg.extraConfig });
    await this._run('wsl', ['-d', distro, '--', '/usr/bin/mkdir', '-m', '0700', '-p', lightningDir]);
    await new Promise((resolve, reject) => {
      const w = this._spawn('wsl', [
        '-d', distro, '--',
        '/usr/bin/install', '-m', '0600', '/dev/stdin', `${lightningDir}/config`,
      ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
      let err = '';
      w.stderr.on('data', (d) => { err += d; });
      w.on('error', (e) => reject(new Error(`writing node config in WSL failed: ${e.message}`)));
      w.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`writing node config in WSL failed: ${err.slice(0, 200)}`)));
      w.stdin.end(confText);
    });

    // 4. spawn lightningd (+ clnrest over HTTPS) inside the distro via argv array (no sh -c).
    const certsDir = `${lightningDir}/${network}`;
    const wslArgs = [
      '-d', distro, '--',
      '/usr/bin/env', 'LD_LIBRARY_PATH=/opt/seqln/lib',
      lightningd, `--lightning-dir=${lightningDir}`,
      `--plugin=${clnrest}`, `--clnrest-port=${port}`,
      '--clnrest-protocol=https', '--clnrest-host=127.0.0.1', `--clnrest-certs=${certsDir}`,
      ...extraArgs,
    ];
    const proc = this._spawn('wsl', wslArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    inst.proc = proc;
    proc.stdout.on('data', (d) => { inst.log(d); if (cfg.onLog) cfg.onLog(network, d.toString()); });
    proc.stderr.on('data', (d) => { inst.log(d); if (cfg.onLog) cfg.onLog(network, d.toString()); });
    proc.on('error', (e) => { inst.lastError = e.message; });
    proc.on('exit', (code, sig) => {
      if (inst.proc === proc) { inst.proc = null; inst.transport = null; }
      if (code && code !== 0) inst.lastError = `SeqLN (WSL) exited ${code}${sig ? '/' + sig : ''}`;
    });

    // 5. wait for readiness + local clnrest CA certificate, then rune -> clnrest transport.
    inst._wslStop = async () => {
      try { await this._run('wsl', ['-d', distro, '--', lightningCli, `--lightning-dir=${lightningDir}`, 'stop'], 15000); } catch {}
      try { await this._run('wsl', ['--terminate', distro], 15000); } catch {}
    };
    const wcli = (args) => this._run('wsl', ['-d', distro, '--', lightningCli, `--lightning-dir=${lightningDir}`, ...args]);
    const deadline = Date.now() + (cfg.timeoutMs || 120000);
    let caCert = '';
    for (;;) {
      try {
        await wcli(['getinfo']);
        caCert = await this._run('wsl', ['-d', distro, '--', '/usr/bin/cat', `${certsDir}/ca.pem`]);
        if (caCert.includes('BEGIN CERTIFICATE')) break;
      } catch {}
      if (Date.now() > deadline) { await this.stop(network); throw new Error(`SeqLN (WSL) did not become ready${inst.lastError ? ' (' + inst.lastError + ')' : ''}`); }
      await new Promise((r) => setTimeout(r, 1500));
    }
    let rune = cfg.rune;
    if (!rune) {
      const out = await wcli(['createrune']);
      rune = JSON.parse(out).rune;
      if (cfg.onRune) try { cfg.onRune(inst.network, rune); } catch {}
    }
    inst.transport = { type: 'rest', host: '127.0.0.1', port, protocol: 'https', rune, caCert };
    return inst.transport;
  }

  // Graceful stop: ask lightningd to shut down (clean db close), then escalate.
  // On Windows, killing wsl.exe does NOT reliably kill lightningd inside the
  // distro, so we `lightning-cli stop` + `wsl --terminate` first.
  async stop(network) {
    const inst = this.instances.get(network);
    if (!inst) return;
    const proc = inst.proc;
    const sock = inst.socketPath;
    const wslStop = inst._wslStop;
    inst.proc = null; inst.socketPath = null; inst.transport = null; inst._wslStop = null;
    if (!proc) return;
    if (wslStop) await wslStop();
    else if (sock) {
      try {
        const { call } = require('./cln');
        await Promise.race([call(sock, 'stop', {}), new Promise((r) => setTimeout(r, 4000))]);
      } catch {}
    }
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 1500));
    try { proc.kill('SIGKILL'); } catch {}
  }

  async stopAll() {
    await Promise.all([...this.instances.keys()].map((n) => this.stop(n)));
  }

  logs(network) {
    const inst = this.instances.get(network);
    return inst ? inst.logs.slice() : [];
  }

  status() {
    const networks = {};
    for (const [n, inst] of this.instances) networks[n] = inst.status();
    const anyRunning = Object.values(networks).some((s) => s.running);
    return { supported: this.supported(), windows: this.isWindows(), running: anyRunning, networks };
  }
}

module.exports = {
  NodeManager,
  waitForFile,
  chainCliName,
  renderConfig,
  writeSecretFile,
  parseProcNetRouteGateway,
  assertNoControlChars,
  assertValidHost,
  assertValidPort,
  assertValidNetwork,
  assertValidPosixPath,
};

// Headless smoke test (Linux):
//   node node.js <lightningdPath> <network> <lightningDir> <libDir> <cliPath> <rpcHost> <rpcPort> <rpcUser> <rpcPass>
if (require.main === module) {
  const [, , lightningdPath, network, lightningDir, libDir, cliPath, host, port, user, pass] = process.argv;
  const { call } = require('./cln');
  const nm = new NodeManager();
  (async () => {
    try {
      const sock = await nm.start(network, {
        lightningdPath, lightningDir, libDir, cliPath,
        backend: { host, port: port ? Number(port) : undefined, user, pass },
        onLog: (_n, l) => process.stderr.write(l),
        timeoutMs: 120000,
      }).then(() => nm.instances.get(network).socketPath);
      const info = await call(sock, 'getinfo', {});
      console.log('MANAGED NODE OK:', { socket: sock, id: info.id, alias: info.alias, network: info.network, blockheight: info.blockheight });
      await nm.stop(network);
      process.exit(0);
    } catch (e) { console.error('MANAGED NODE FAIL:', e.message); await nm.stopAll(); process.exit(1); }
  })();
}
